# Physics constraints: spring/wind secondary motion for bones. Port of Lithe's src/core/physics.ts.
#
# Deterministic: the same sequence of update(dt) calls always gives the same result. All solver
# state is double precision in TS (Float64Array), so plain Python floats match it exactly.
#
# Spring model (see physics.ts for the full description): each constraint simulates a 2D damped
# spring particle p in world space chasing the bone's pre-physics animated tip T, in fixed
# sub-steps h <= PHYSICS_STEP, with the target interpolated from the previous step's tip. From
# p and lag = p - T three channels (scaled by mix) are applied in order: translate (origin
# lag), rotate (swing toward p), scale (axial squash/stretch, optional volume preservation).

import math

from .animation import apply_animation

# Largest simulation sub-step in seconds.
PHYSICS_STEP = 1 / 60
# update(dt) clamps dt to this, so a stall does not explode the springs.
PHYSICS_MAX_DT = 0.1

RAD_TO_DEG = 180 / math.pi
TAU = 2 * math.pi
EPS = 1e-9

# Default pre-roll for looping animations is capped at this many seconds.
MAX_DEFAULT_PREROLL = 30
# No pre-roll, explicit or default, exceeds this many seconds.
MAX_PREROLL = 3600


def _num(v, default):
    """TS `v ?? default`."""
    return default if v is None else v


def _js_round(x):
    """JavaScript Math.round (half rounds toward +infinity)."""
    return math.floor(x + 0.5)


class PhysicsSolver(object):
    """
    Spring/wind solver for a rig's `physics` list (dicts with PhysicsData's camelCase keys).

    Raises if a constraint names an unknown bone, a bone with length <= 0, or two constraints
    target the same bone. Constraints are processed parents-first (ascending bone index)
    regardless of their order in `physics_list`.
    """

    def __init__(self, skeleton, physics_list):
        self.skeleton = skeleton
        seen = set()
        items = []
        for data in physics_list or ():
            idx = skeleton.bone_index(data['bone'])  # raises on unknown bone
            length = skeleton.bones[idx].get('length')
            if not (isinstance(length, (int, float)) and length > 0):
                raise ValueError('Physics constraint "%s": bone "%s" must have length > 0'
                                 % (data.get('name'), data['bone']))
            if idx in seen:
                raise ValueError('Physics constraint "%s": bone "%s" already has a constraint'
                                 % (data.get('name'), data['bone']))
            seen.add(idx)
            items.append((idx, data))
        items.sort(key=lambda it: it[0])  # stable, like Array.prototype.sort
        n = len(items)
        self.count = n
        self.bone = [0] * n
        self.parent = [-1] * n
        self.length = [0.0] * n
        self.strength = [0.0] * n
        self.damping = [0.0] * n
        self.mix = [0.0] * n
        self.gravity = [0.0] * n
        self.wind = [0.0] * n
        self.windGust = [0.0] * n
        self.windFreq = [0.0] * n
        self.windPhase = [0.0] * n
        self.windTime = 0.0
        self.limit = [0.0] * n
        self.rotateAmt = [0.0] * n
        self.translateAmt = [0.0] * n
        self.scaleAmt = [0.0] * n
        self.volume = [False] * n
        self.limitTranslate = [0.0] * n
        self.limitScale = [0.0] * n
        self.px = [0.0] * n
        self.py = [0.0] * n
        self.vx = [0.0] * n
        self.vy = [0.0] * n
        self.prevX = [0.0] * n
        self.prevY = [0.0] * n
        self.started = [False] * n
        for k in range(n):
            idx, data = items[k]
            self.bone[k] = idx
            b = skeleton.bones[idx]
            self.length[k] = b['length']
            parent_name = b.get('parent')
            self.parent[k] = -1 if parent_name is None else skeleton.bone_index(parent_name)
            # Float64Array stores Number(x): coerce (missing required fields become NaN in TS).
            self.strength[k] = float(_num(data.get('strength'), math.nan))
            self.damping[k] = float(_num(data.get('damping'), math.nan))
            self.mix[k] = float(_num(data.get('mix'), math.nan))
            self.gravity[k] = float(_num(data.get('gravity'), math.nan))
            self.wind[k] = float(_num(data.get('wind'), math.nan))
            self.windGust[k] = float(_num(data.get('windGust'), 0))
            self.windFreq[k] = float(_num(data.get('windFreq'), 0))
            self.windPhase[k] = math.fmod(float(_num(data.get('windPhase'), 0)), 1.0)
            self.limit[k] = float(_num(data.get('limit'), math.nan))
            self.rotateAmt[k] = float(_num(data.get('rotate'), 1))
            self.translateAmt[k] = float(_num(data.get('translate'), 0))
            self.scaleAmt[k] = float(_num(data.get('scale'), 0))
            self.volume[k] = bool(data.get('volume'))
            self.limitTranslate[k] = float(_num(data.get('limitTranslate'), 0))
            self.limitScale[k] = float(_num(data.get('limitScale'), 0))

    def reset(self):
        """Forget all simulation state. The next update() snaps each particle to its target with zero velocity."""
        self.windTime = 0.0
        n = self.count
        self.started = [False] * n
        self.vx = [0.0] * n
        self.vy = [0.0] * n

    def update(self, dt, time=None, loop_duration=0):
        """
        Advance the simulation by dt seconds and apply it to the skeleton.

        Precondition: the skeleton has just been posed for the new moment WITHOUT physics (e.g.
        by apply_animation) and its world transforms are up to date. Call exactly once per
        posing. `time` is the animation clock in seconds at the end of this step; if None the
        wind clock advances by the simulated step. `loop_duration` is 0 for a one-shot.
        """
        sk = self.skeleton
        step = dt
        if not (step > 0):
            step = 0.0
        elif step > PHYSICS_MAX_DT:
            step = PHYSICS_MAX_DT
        legacy_steps = max(1, math.ceil(step / PHYSICS_STEP))
        # Subtraction at a wrapped endpoint can round a nominal 1/60 s step slightly upward.
        breeze_steps = max(1, math.ceil((step - EPS) / PHYSICS_STEP))
        self.windTime = self.windTime + step if time is None else time
        wind_time = self.windTime

        world = sk.world
        poses = sk.pose
        update_from = sk.update_world_from
        hypot = math.hypot
        sin = math.sin
        fmod = math.fmod
        started = self.started
        pxs = self.px
        pys = self.py
        vxs = self.vx
        vys = self.vy
        prev_xs = self.prevX
        prev_ys = self.prevY

        for k in range(self.count):
            b = self.bone[k]
            update_from(b)
            w = world[b]
            length = self.length[k]
            ox = w[4]
            oy = w[5]
            tx = w[0] * length + ox
            ty = w[1] * length + oy

            if not started[k]:
                started[k] = True
                pxs[k] = tx
                pys[k] = ty
                vxs[k] = 0.0
                vys[k] = 0.0
                prev_xs[k] = tx
                prev_ys[k] = ty

            if step > 0:
                strength = self.strength[k]
                damping = self.damping[k]
                wind = self.wind[k]
                gust = self.windGust[k]
                freq = self.windFreq[k]
                breezy = gust > 0 and freq > 0
                n = breeze_steps if breezy else legacy_steps
                h = step / n
                # A loop uses at least one whole wind cycle, so forcing matches across the wrap.
                cycles = max(1, _js_round(freq * loop_duration)) if (breezy and loop_duration > 0) else 0
                gravity = self.gravity[k]
                wphase = self.windPhase[k]
                ax0 = prev_xs[k]
                ay0 = prev_ys[k]
                px = pxs[k]
                py = pys[k]
                vx = vxs[k]
                vy = vys[k]
                dtx = tx - ax0
                dty = ty - ay0
                for s in range(1, n + 1):
                    f = s / n
                    target_x = ax0 + dtx * f
                    target_y = ay0 + dty * f
                    acc_x = strength * (target_x - px) - damping * vx + wind
                    if breezy:
                        t = wind_time - (n - s) * h
                        if cycles > 0:
                            phase = (fmod(t, loop_duration) / loop_duration) * cycles
                        else:
                            phase = t * freq
                        acc_x += gust * sin(TAU * (fmod(phase, 1.0) + wphase))
                    acc_y = strength * (target_y - py) - damping * vy + gravity
                    vx += acc_x * h
                    vy += acc_y * h
                    px += vx * h
                    py += vy * h
                pxs[k] = px
                pys[k] = py
                vxs[k] = vx
                vys[k] = vy

            ux = tx - ox
            uy = ty - oy
            u_len = hypot(ux, uy)
            lag_x = pxs[k] - tx
            lag_y = pys[k] - ty
            mix = self.mix[k]
            pi = self.parent[k]
            pw = world[pi] if pi >= 0 else None
            pose = poses[b]

            # 1. Positional lag (origin lags its animated world position).
            t_amt = self.translateAmt[k]
            if t_amt > 0 and mix > 0:
                dx = lag_x
                dy = lag_y
                lim_t = self.limitTranslate[k]
                if lim_t > 0:
                    mag = hypot(dx, dy)
                    if mag > lim_t:
                        sc = lim_t / mag
                        dx *= sc
                        dy *= sc
                dx *= t_amt * mix
                dy *= t_amt * mix
                if pw is not None:
                    det = pw[0] * pw[3] - pw[1] * pw[2]
                    if abs(det) > EPS:
                        pose.x += (pw[3] * dx - pw[2] * dy) / det
                        pose.y += (-pw[1] * dx + pw[0] * dy) / det
                else:
                    pose.x += dx
                    pose.y += dy

            # 2. Angular swing.
            r_amt = self.rotateAmt[k]
            if r_amt > 0:
                qx = pxs[k] - ox
                qy = pys[k] - oy
                delta = 0.0
                if hypot(qx, qy) > EPS and u_len > EPS:
                    delta = math.atan2(ux * qy - uy * qx, ux * qx + uy * qy) * RAD_TO_DEG
                    limit = self.limit[k]
                    if limit > 0:
                        delta = min(limit, max(-limit, delta))
                    delta *= mix if r_amt == 1 else r_amt * mix
                if pw is not None and pw[0] * pw[3] - pw[1] * pw[2] < 0:
                    delta = -delta
                pose.rotation += delta

            # 3. Axial squash & stretch (optional volume preservation on the cross axis).
            s_amt = self.scaleAmt[k]
            if s_amt > 0 and mix > 0 and u_len > EPS:
                along = (lag_x * ux + lag_y * uy) / (u_len * u_len)
                lim_s = self.limitScale[k]
                if lim_s > 0:
                    along = min(lim_s, max(-lim_s, along))
                factor = max(0.1, 1 + along * s_amt * mix)
                pose.scaleX *= factor
                if self.volume[k]:
                    pose.scaleY /= factor

            update_from(b)
            prev_xs[k] = tx
            prev_ys[k] = ty


def pose_at(skeleton, anim, solver, time, preroll=None, after_animation=None):
    """
    Pose the skeleton at `time`, reproducibly, including physics.

    `preroll`: seconds of simulation before `time` (default: two durations for a looping
    animation, at most 30 s; for a one-shot, from time 0). Never more than 3600 s. Ignored
    without a solver. `after_animation(time, anim)` is called right after every
    apply_animation / setup-pose step and before physics, with world transforms up to date
    (used to run IK); it must leave world transforms up to date.
    """
    after = after_animation
    if not anim:
        skeleton.set_to_setup_pose()
        skeleton.update_world_transforms()
        if after is not None:
            after(time, anim)
        if solver is not None:
            solver.reset()
            solver.update(0)
        return
    if solver is None:
        apply_animation(skeleton, anim, time)
        if after is not None:
            after(time, anim)
        return
    if preroll is None:
        duration = anim['duration']
        if anim.get('loop') and duration > 0:
            preroll = min(2 * duration, MAX_DEFAULT_PREROLL)
        else:
            preroll = time
    if not (preroll > 0):
        preroll = 0
    if preroll > MAX_PREROLL:
        preroll = MAX_PREROLL

    solver.reset()
    loop_duration = anim['duration'] if anim.get('loop') else 0
    t0 = time - preroll
    apply_animation(skeleton, anim, t0)
    if after is not None:
        after(t0, anim)
    solver.update(0, t0, loop_duration)
    prev_t = t0
    k = 1
    while prev_t < time:
        t = t0 + k * PHYSICS_STEP
        step = PHYSICS_STEP
        if t >= time - EPS:
            t = time
            step = max(0, time - prev_t)
        apply_animation(skeleton, anim, t)
        if after is not None:
            after(t, anim)
        solver.update(step, t, loop_duration)
        prev_t = t
        k += 1

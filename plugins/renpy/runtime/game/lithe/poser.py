# The order in which a character is posed. Port of Lithe's src/core/poser.ts.
#
#   1. animation tracks
#   2. IK, transform and follow constraints, in one shared order: those with a finite `order`
#      first (ascending; ties: IK, then transforms, then follows, then array order), then the rest:
#      all IK in array order, then all transforms, then all follows
#   3. physics constraints   4. path constraints

import math

from .animation import animation_time, apply_animation
from .constraint_tracks import sample_ik_flag, sample_mix
from .expression import ExpressionStack
from .follow import FOLLOW_MIX_PROPERTIES, FollowSolver
from .ik import IkSolver
from .paths import PathSolver
from .physics import PHYSICS_STEP, PhysicsSolver, pose_at
from .transform_constraint import TransformSolver
from .warp import WarpEvaluator


def _finite_order(c):
    order = c.get('order')
    return isinstance(order, (int, float)) and not isinstance(order, bool) and math.isfinite(order)


class _Clock(object):
    """The pre-roll clock handed to pose_at when an expression stack sets the bones."""

    def __init__(self):
        self.anim = {'name': '', 'duration': 0, 'loop': False, 'tracks': []}


class Poser(object):
    def __init__(self, skeleton, rig):
        self.skeleton = skeleton
        self.rig = rig
        ik = rig.get('ik') or []
        transforms = rig.get('transforms') or []
        follows = rig.get('follows') or []
        self.ik = IkSolver(skeleton, ik) if ik else None
        self.transforms = TransformSolver(skeleton, transforms) if transforms else None
        self.follows = FollowSolver(skeleton, follows) if follows else None
        self.ik_index = dict((c['name'], i) for i, c in enumerate(ik))
        self.follow_index = dict((c['name'], i) for i, c in enumerate(follows))
        groups = (ik, transforms, follows)
        ordered = []
        for kind in range(3):
            for i, c in enumerate(groups[kind]):
                if _finite_order(c):
                    ordered.append((c['order'], kind, i))
        ordered.sort()
        steps = [(kind, i) for _order, kind, i in ordered]
        for kind in range(3):
            for i, c in enumerate(groups[kind]):
                if not _finite_order(c):
                    steps.append((kind, i))
        self.steps = steps
        physics = rig.get('physics') or []
        self.physics = PhysicsSolver(skeleton, physics) if physics else None
        constraints = rig.get('pathConstraints') or []
        self.paths = PathSolver(skeleton, rig.get('paths') or [], constraints) if constraints else None
        self.warps = WarpEvaluator(rig) if rig.get('warps') else None
        self.applied_constraint_tracks = False
        self.cached_stack = None
        self.clock = _Clock()
        self.active_pose_stack = None

    @property
    def has_physics(self):
        return self.physics is not None

    @property
    def has_warps(self):
        return self.warps is not None

    def sample_warps(self, anim, time, expression=None):
        if self.warps is not None:
            self.warps.sample_frame(anim, time, expression)

    def apply_layer_warps(self, layer_name, positions):
        if self.warps is not None:
            self.warps.apply_layer(layer_name, self.skeleton, positions)

    def solve_ik(self, time, anim, stack=None):
        """Everything that must be solved before physics looks at the pose."""
        if self.applied_constraint_tracks:
            if self.ik is not None:
                self.ik.reset_mixes()
            if self.follows is not None:
                self.follows.reset_mixes()
        self.applied_constraint_tracks = stack is not None or bool(anim is not None and anim.get('constraintTracks'))
        if stack is not None:
            for name, state in stack.constraint_samples(time).items():
                mixes, flags = _state_parts(state)
                ik = self.ik_index.get(name)
                if ik is not None:
                    self.ik.set_mix(ik, mixes.get('mix'), flags.get('bend'), flags.get('stretch'), flags.get('compress'))
                follow = self.follow_index.get(name)
                if follow is not None:
                    for component, prop in enumerate(FOLLOW_MIX_PROPERTIES):
                        value = mixes.get(prop)
                        if value is not None:
                            self.follows.set_mix(follow, component, value)
        elif anim is not None and self.applied_constraint_tracks:
            t = animation_time(anim, time)
            for track in anim['constraintTracks']:
                mix = sample_mix(track['keys'], t)
                if track['prop'] == 'mix':
                    idx = self.ik_index.get(track['constraint'])
                    if idx is not None:
                        flags = track.get('flags')
                        self.ik.set_mix(idx, mix, sample_ik_flag(flags, t, 'bend'), sample_ik_flag(flags, t, 'stretch'),
                                        sample_ik_flag(flags, t, 'compress'))
                elif mix is not None:
                    idx = self.follow_index.get(track['constraint'])
                    prop = track['prop']
                    if idx is not None and prop in FOLLOW_MIX_PROPERTIES:
                        self.follows.set_mix(idx, FOLLOW_MIX_PROPERTIES.index(prop), mix)
        for kind, i in self.steps:
            if kind == 0:
                self.ik.solve_one(i)
            elif kind == 1:
                self.transforms.solve_one(i)
            else:
                self.follows.solve_one(i)

    def expression_stack(self, anim, layers=None, params=None, outgoing=None, outgoing_pose=None):
        active = False
        if layers:
            for layer in layers:
                if layer.weight > 0:
                    active = True
                    break
        if not (anim is not None and anim.get('mask')) and not active and not (outgoing is not None and outgoing.weight) \
                and not self.rig.get('parameters'):
            return None
        if self.cached_stack is None:
            self.cached_stack = ExpressionStack(self.rig)
        return self.cached_stack.configure(anim, layers=layers, params=params, outgoing=outgoing, outgoing_pose=outgoing_pose)

    def pose_tracks(self, anim, time, stack=None):
        if stack is not None:
            stack.apply_bones(self.skeleton, time)
        else:
            apply_animation(self.skeleton, anim, time)
        self.solve_ik(time, anim, stack)

    def _solve_stack_pose(self, t, _anim=None):
        self.pose_tracks(self.clock.anim, t, self.active_pose_stack)

    def pose_at(self, anim, time, physics=True, layers=None, params=None, outgoing=None, outgoing_pose=None):
        """
        Pose at an exact time, reproducibly (physics is pre-simulated up to `time`). Without an
        animation this is the setup pose with IK applied. Returns the active ExpressionStack, if any.
        """
        solver = self.physics if physics else None
        stack = self.expression_stack(anim, layers, params, outgoing, outgoing_pose)
        if stack is None:
            pose_at(self.skeleton, anim, solver, time, after_animation=self.solve_ik)
        else:
            clock = self.clock.anim
            clock['name'] = anim['name'] if anim is not None else ''
            clock['duration'] = anim['duration'] if anim is not None else max(0, time)
            clock['loop'] = anim.get('loop', False) if anim is not None else False
            self.active_pose_stack = stack
            pose_at(self.skeleton, clock, solver, time, after_animation=self._solve_stack_pose)
            self.active_pose_stack = None
        if self.paths is not None:
            self.paths.solve()
        return stack

    def advance(self, anim, time, dt, physics=True, layers=None, params=None, outgoing=None, outgoing_pose=None):
        """Continue playback: pose at `time`, advancing physics by `dt` seconds from its current state."""
        stack = self.expression_stack(anim, layers, params, outgoing, outgoing_pose)
        self.pose_tracks(anim, time, stack)
        if physics and self.physics is not None:
            self.physics.update(dt, time, anim['duration'] if anim.get('loop') else 0)
        if self.paths is not None:
            self.paths.solve()
        return stack

    def advance_to(self, anim, from_time, to_time, physics=True, layers=None, params=None, outgoing=None, outgoing_pose=None):
        """Advance from `from_time` to `to_time` in fixed PHYSICS_STEP sub-steps without a pre-roll."""
        use_physics = physics and self.physics is not None
        stack = self.expression_stack(anim, layers, params, outgoing, outgoing_pose)
        loop_duration = anim['duration'] if anim.get('loop') else 0
        if not use_physics or not to_time > from_time:
            self.pose_tracks(anim, to_time, stack)
            if use_physics:
                self.physics.update(0, to_time, loop_duration)
            if self.paths is not None:
                self.paths.solve()
            return stack
        prev = from_time
        k = 1
        while prev < to_time:
            t = from_time + k * PHYSICS_STEP
            step = PHYSICS_STEP
            if t >= to_time - 1e-9:
                t = to_time
                step = min(PHYSICS_STEP, max(0, to_time - prev))
            self.pose_tracks(anim, t, stack)
            self.physics.update(step, t, loop_duration)
            prev = t
            k += 1
        if self.paths is not None:
            self.paths.solve()
        return stack


def _state_parts(state):
    if isinstance(state, dict):
        return state.get('mixes') or {}, state.get('flags') or {}
    return getattr(state, 'mixes', None) or {}, getattr(state, 'flags', None) or {}

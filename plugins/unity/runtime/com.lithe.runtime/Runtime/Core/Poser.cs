using System;
using System.Collections.Generic;

namespace Lithe.Core
{
    public sealed class PoseOptions : ExpressionOptions
    {
        /// <summary>Run physics constraints. Default true.</summary>
        public bool Physics = true;
    }

    /// <summary>
    /// The one place that knows the order in which a rig is posed:
    ///   1. animation tracks (the expression stack when layers, parameters or a crossfade are active)
    ///   2. IK, transform and follow constraints in one shared order: those with a finite `order`
    ///      first (ascending; ties: IK, then transforms, then follows, then array order), then the
    ///      rest: all IK, then all transforms, then all follows
    ///   3. physics constraints   4. path constraints
    /// Port of src/core/poser.ts.
    /// </summary>
    public sealed class Poser
    {
        public readonly Skeleton Skeleton;
        private readonly RuntimeData rig;
        private readonly IkSolver ik;
        private readonly PhysicsSolver physics;
        private readonly PathSolver paths;
        private readonly TransformSolver transforms;
        private readonly FollowSolver follows;
        private readonly WarpEvaluator warps;
        /// <summary>Solve steps in order: kind 0 = IK, 1 = transform, 2 = follow; index within that solver.</summary>
        private readonly List<int> stepKind = new List<int>();
        private readonly List<int> stepIndex = new List<int>();
        private readonly Dictionary<string, int> ikIndex = new Dictionary<string, int>(StringComparer.Ordinal);
        private readonly Dictionary<string, int> followIndex = new Dictionary<string, int>(StringComparer.Ordinal);
        private bool appliedConstraintTracks;
        private ExpressionStack cachedStack;
        private readonly AnimationData poseClock = new AnimationData();
        private ExpressionStack activePoseStack;
        private readonly Action<double, AnimationData> solvePlain;
        private readonly Action<double, AnimationData> solveStackPose;

        private struct OrderedStep
        {
            public double Order;
            public int Kind;
            public int Index;
        }

        public Poser(Skeleton skeleton, RuntimeData rig)
        {
            Skeleton = skeleton;
            this.rig = rig;
            solvePlain = delegate (double time, AnimationData anim) { SolveIk(time, anim, null); };
            solveStackPose = delegate (double time, AnimationData anim) { PoseTracks(poseClock, time, activePoseStack); };
            if (rig.Ik.Length > 0) ik = new IkSolver(skeleton, rig.Ik);
            if (rig.Transforms.Length > 0) transforms = new TransformSolver(skeleton, rig.Transforms);
            if (rig.Follows.Length > 0) follows = new FollowSolver(skeleton, rig.Follows);
            for (int i = 0; i < rig.Ik.Length; i++) ikIndex[rig.Ik[i].Name] = i;
            for (int i = 0; i < rig.Follows.Length; i++) followIndex[rig.Follows[i].Name] = i;

            var ordered = new List<OrderedStep>();
            for (int i = 0; i < rig.Ik.Length; i++) if (rig.Ik[i].Order.HasValue) ordered.Add(new OrderedStep { Order = rig.Ik[i].Order.Value, Kind = 0, Index = i });
            for (int i = 0; i < rig.Transforms.Length; i++) if (rig.Transforms[i].Order.HasValue) ordered.Add(new OrderedStep { Order = rig.Transforms[i].Order.Value, Kind = 1, Index = i });
            for (int i = 0; i < rig.Follows.Length; i++) if (rig.Follows[i].Order.HasValue) ordered.Add(new OrderedStep { Order = rig.Follows[i].Order.Value, Kind = 2, Index = i });
            // (order, kind, index) is a total order, so an unstable sort gives the same result.
            ordered.Sort(delegate (OrderedStep a, OrderedStep b)
            {
                int c = a.Order.CompareTo(b.Order);
                if (c != 0) return c;
                c = a.Kind.CompareTo(b.Kind);
                return c != 0 ? c : a.Index.CompareTo(b.Index);
            });
            for (int i = 0; i < ordered.Count; i++)
            {
                stepKind.Add(ordered[i].Kind);
                stepIndex.Add(ordered[i].Index);
            }
            for (int i = 0; i < rig.Ik.Length; i++) if (!rig.Ik[i].Order.HasValue) { stepKind.Add(0); stepIndex.Add(i); }
            for (int i = 0; i < rig.Transforms.Length; i++) if (!rig.Transforms[i].Order.HasValue) { stepKind.Add(1); stepIndex.Add(i); }
            for (int i = 0; i < rig.Follows.Length; i++) if (!rig.Follows[i].Order.HasValue) { stepKind.Add(2); stepIndex.Add(i); }

            if (rig.Physics.Length > 0) physics = new PhysicsSolver(skeleton, rig.Physics);
            if (rig.PathConstraints.Length > 0) paths = new PathSolver(skeleton, rig.Paths, rig.PathConstraints);
            if (rig.Warps.Length > 0) warps = new WarpEvaluator(rig.Warps);
        }

        public bool HasPhysics { get { return physics != null; } }
        public bool HasWarps { get { return warps != null; } }

        /// <summary>Sample active warp cage deltas for the current frame (no-op without warps).</summary>
        public void SampleWarps(AnimationData anim, double time, ExpressionStack expression)
        {
            if (warps != null) warps.SampleFrame(anim, time, expression);
        }

        /// <summary>Apply all active warps targeting `layerName` to skinned positions in place.</summary>
        public void ApplyLayerWarps(string layerName, float[] positions)
        {
            if (warps != null) warps.ApplyLayer(layerName, Skeleton, positions);
        }

        /// <summary>Everything that must be solved before physics looks at the pose.</summary>
        private void SolveIk(double time, AnimationData anim, ExpressionStack stack)
        {
            if (appliedConstraintTracks)
            {
                if (ik != null) ik.ResetMixes();
                if (follows != null) follows.ResetMixes();
            }
            bool animHasTracks = anim != null && anim.ConstraintTracks != null && anim.ConstraintTracks.Length > 0;
            appliedConstraintTracks = stack != null || animHasTracks;
            if (stack != null)
            {
                List<ConstraintSample> samples = stack.ConstraintSamples(time);
                for (int s = 0; s < samples.Count; s++)
                {
                    ConstraintSample state = samples[s];
                    int idx;
                    if (ikIndex.TryGetValue(state.Name, out idx))
                    {
                        ik.SetMix(idx, state.Mixes[ConstraintProp.Mix], state.Bend, state.Stretch, state.Compress);
                    }
                    if (followIndex.TryGetValue(state.Name, out idx))
                    {
                        for (int component = 0; component < ConstraintProp.FollowCount; component++)
                        {
                            double? value = state.Mixes[component + 1];
                            if (value.HasValue) follows.SetMix(idx, component, value.Value);
                        }
                    }
                }
            }
            else if (animHasTracks)
            {
                double t = AnimationSampler.AnimationTime(anim, time);
                ConstraintTrack[] tracks = anim.ConstraintTracks;
                for (int i = 0; i < tracks.Length; i++)
                {
                    ConstraintTrack track = tracks[i];
                    double? mix = AnimationSampler.SampleMix(track.Keys, t);
                    int idx;
                    if (track.Prop == ConstraintProp.Mix)
                    {
                        if (ikIndex.TryGetValue(track.Constraint, out idx))
                        {
                            ik.SetMix(idx, mix, AnimationSampler.SampleIkBend(track.Flags, t),
                                AnimationSampler.SampleIkStretch(track.Flags, t), AnimationSampler.SampleIkCompress(track.Flags, t));
                        }
                    }
                    else if (mix.HasValue)
                    {
                        if (followIndex.TryGetValue(track.Constraint, out idx)) follows.SetMix(idx, track.Prop - 1, mix.Value);
                    }
                }
            }
            for (int i = 0; i < stepKind.Count; i++)
            {
                int k = stepKind[i];
                if (k == 0) ik.SolveOne(stepIndex[i]);
                else if (k == 1) transforms.SolveOne(stepIndex[i]);
                else follows.SolveOne(stepIndex[i]);
            }
        }

        /// <summary>The expression stack for this pose, or null when a plain single-clip pose is enough.</summary>
        public ExpressionStack StackFor(AnimationData anim, PoseOptions options)
        {
            bool hasActiveLayer = false;
            IList<AnimationLayer> layers = options != null ? options.Layers : null;
            if (layers != null)
            {
                for (int i = 0; i < layers.Count; i++)
                {
                    if (layers[i].Weight > 0)
                    {
                        hasActiveLayer = true;
                        break;
                    }
                }
            }
            bool hasOutgoing = options != null && options.Outgoing != null && options.Outgoing.Weight != 0 && !double.IsNaN(options.Outgoing.Weight);
            if ((anim == null || anim.Mask == null) && !hasActiveLayer && !hasOutgoing && rig.Parameters.Length == 0) return null;
            if (cachedStack == null) cachedStack = new ExpressionStack(rig);
            return cachedStack.Configure(anim, options);
        }

        private void PoseTracks(AnimationData anim, double time, ExpressionStack stack)
        {
            if (stack != null) stack.ApplyBones(Skeleton, time);
            else AnimationSampler.ApplyAnimation(Skeleton, anim, time);
            SolveIk(time, anim, stack);
        }

        /// <summary>
        /// Pose at an exact time, reproducibly (physics is pre-simulated up to `time`). Without an
        /// animation this is the setup pose with constraints applied. Use after any jump in time.
        /// Returns the active ExpressionStack (reused across frames), or null.
        /// </summary>
        public ExpressionStack PoseAt(AnimationData anim, double time, PoseOptions options)
        {
            PhysicsSolver solver = options != null && !options.Physics ? null : physics;
            ExpressionStack stack = StackFor(anim, options);
            if (stack == null) PhysicsSolver.PoseAt(Skeleton, anim, solver, time, solvePlain);
            else
            {
                // The driver supplies the pre-roll clock; the stack itself sets each local transform.
                poseClock.Name = anim != null ? anim.Name : "";
                poseClock.Duration = anim != null ? anim.Duration : Math.Max(0, time);
                poseClock.Loop = anim != null && anim.Loop;
                activePoseStack = stack;
                PhysicsSolver.PoseAt(Skeleton, poseClock, solver, time, solveStackPose);
                activePoseStack = null;
            }
            // Path chains carry no physics or IK (validated), so placing them once at the end is enough.
            if (paths != null) paths.Solve();
            return stack;
        }

        /// <summary>
        /// Continue playback: pose at `time`, advancing physics by `dt` seconds from its current
        /// state. Call PoseAt() first (and again after any jump) so physics has a state to continue.
        /// </summary>
        public ExpressionStack Advance(AnimationData anim, double time, double dt, PoseOptions options)
        {
            ExpressionStack stack = StackFor(anim, options);
            PoseTracks(anim, time, stack);
            if ((options == null || options.Physics) && physics != null) physics.Update(dt, time, anim.Loop ? anim.Duration : 0);
            if (paths != null) paths.Solve();
            return stack;
        }
    }
}

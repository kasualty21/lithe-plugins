using System;
using System.Collections.Generic;

namespace Lithe.Core
{
    /// <summary>One clip layered over the base animation.</summary>
    public sealed class AnimationLayer
    {
        public AnimationData Animation;
        /// <summary>Local clock. Null follows the pose clock (plus ClockOffset); a number holds the layer at that time.</summary>
        public double? Time;
        /// <summary>Offset from the pose clock for a running layer, including during physics pre-roll.</summary>
        public double ClockOffset;
        public double Weight;
        public LayerMode Mode = LayerMode.Add;
    }

    /// <summary>What to layer over the base animation when posing.</summary>
    public class ExpressionOptions
    {
        public IList<AnimationLayer> Layers;
        public IDictionary<string, double> Params;
        /// <summary>Previous base during a crossfade, including its setup values for unkeyed channels.</summary>
        public AnimationLayer Outgoing;
        /// <summary>Pre-blended local bone poses for Outgoing (one per bone), used instead of re-sampling it.</summary>
        public BonePose[] OutgoingPose;
        /// <summary>Include rig parameter clips. Default true.</summary>
        public bool IncludeParameters = true;
    }

    /// <summary>The sampled state of one IK or follow constraint; null fields mean "use the setup value".</summary>
    public sealed class ConstraintSample
    {
        public string Name;
        /// <summary>Indexed by ConstraintProp.</summary>
        public readonly double?[] Mixes = new double?[ConstraintProp.Count];
        public int? Bend;
        public bool? Stretch;
        public bool? Compress;
    }

    /// <summary>
    /// Evaluates the base first, then explicit layers in order, then parameters in rig order.
    /// Add uses setup-relative offsets (scales multiply by a factor interpolated from one).
    /// Replace interpolates only keyed properties toward their setup-relative values.
    /// Deform is additive or replace; colour and constraint mixes always interpolate.
    /// Visibility, draw order and IK flags step at weight >= 0.5 when a key is in effect.
    /// A parameter at its default value switches no layers and no draw order.
    /// An omitted mask permits all tracks; in a present mask, omitted lists select nothing.
    /// Bone selection includes descendants. Port of src/core/expression.ts.
    /// </summary>
    public sealed class ExpressionStack
    {
        private sealed class ClipEntry
        {
            public AnimationData Animation;
            public double? Time;
            public double ClockOffset;
            public double Weight;
            public LayerMode Mode;
            public HashSet<string> Bones;
            public HashSet<string> Layers;
            public bool Complete;
            public bool AtRest;
            public BonePose[] Poses;
        }

        private sealed class ResolvedMask
        {
            public HashSet<string> Bones;
            public HashSet<string> Layers;
        }

        private readonly RuntimeData rig;
        private readonly List<ClipEntry> clips = new List<ClipEntry>();
        private int clipCount;
        private bool hasConstraintClips;
        private bool hasDrawOrderClips;
        private bool hasCompleteClip;
        private readonly Dictionary<string, IkData> ik = new Dictionary<string, IkData>(StringComparer.Ordinal);
        private readonly Dictionary<string, FollowConstraintData> follows = new Dictionary<string, FollowConstraintData>(StringComparer.Ordinal);
        private readonly Dictionary<string, WarpDeformerData> warps = new Dictionary<string, WarpDeformerData>(StringComparer.Ordinal);
        private readonly Dictionary<AnimationMask, ResolvedMask> maskCache = new Dictionary<AnimationMask, ResolvedMask>();
        private readonly LayerState scratchLayerState = new LayerState();
        private readonly Dictionary<int, float[]> scratchDeforms = new Dictionary<int, float[]>();
        private readonly Dictionary<int, float[]> scratchWarps = new Dictionary<int, float[]>();
        private double[] scratchCompleteVals = new double[0];
        private bool[] scratchCompleteSet = new bool[0];
        private readonly List<ConstraintSample> scratchConstraints = new List<ConstraintSample>();
        private readonly List<ConstraintSample> scratchOutgoing = new List<ConstraintSample>();
        private static readonly List<ConstraintSample> EmptyConstraints = new List<ConstraintSample>();
        private string[] rigLayerNames;

        public ExpressionStack(RuntimeData rig)
        {
            this.rig = rig;
            for (int i = 0; i < rig.Ik.Length; i++) ik[rig.Ik[i].Name] = rig.Ik[i];
            for (int i = 0; i < rig.Follows.Length; i++) follows[rig.Follows[i].Name] = rig.Follows[i];
            for (int i = 0; i < rig.Warps.Length; i++) warps[rig.Warps[i].Name] = rig.Warps[i];
        }

        /// <summary>The named bones plus all their descendants.</summary>
        public static HashSet<string> MaskedBones(BoneData[] bones, AnimationMask mask)
        {
            var allowed = new HashSet<string>(mask.Bones, StringComparer.Ordinal);
            for (int i = 0; i < bones.Length; i++)
            {
                if (bones[i].Parent != null && allowed.Contains(bones[i].Parent)) allowed.Add(bones[i].Name);
            }
            return allowed;
        }

        /// <summary>The clip time a parameter value maps to.</summary>
        public static double ParameterTime(double min, double max, double value, double duration)
        {
            return Math.Min(1, Math.Max(0, (value - min) / (max - min))) * duration;
        }

        private static double Mix(double from, double to, double weight)
        {
            return weight == 1 ? to : from + (to - from) * weight;
        }

        private ResolvedMask ResolveMask(AnimationMask mask)
        {
            ResolvedMask cached;
            if (!maskCache.TryGetValue(mask, out cached))
            {
                cached = new ResolvedMask { Bones = MaskedBones(rig.Bones, mask), Layers = new HashSet<string>(mask.Layers, StringComparer.Ordinal) };
                maskCache[mask] = cached;
            }
            return cached;
        }

        private AnimationData FindNonLoopingAnimation(string name)
        {
            AnimationData[] animations = rig.Animations;
            for (int i = 0; i < animations.Length; i++)
            {
                if (animations[i].Name == name && !animations[i].Loop) return animations[i];
            }
            return null;
        }

        private void PushClip(AnimationData animation, double? time, double clockOffset, double weight, LayerMode mode, bool complete, bool atRest, BonePose[] poses)
        {
            if (!(weight > 0)) return;
            ResolvedMask resolved = animation.Mask != null ? ResolveMask(animation.Mask) : null;
            int idx = clipCount++;
            ClipEntry entry;
            if (idx < clips.Count) entry = clips[idx];
            else
            {
                entry = new ClipEntry();
                clips.Add(entry);
            }
            entry.Animation = animation;
            entry.Time = time;
            entry.ClockOffset = clockOffset;
            entry.Weight = weight;
            entry.Mode = mode;
            entry.Bones = resolved != null ? resolved.Bones : null;
            entry.Layers = resolved != null ? resolved.Layers : null;
            entry.Complete = complete;
            entry.AtRest = atRest;
            entry.Poses = poses;
            if (complete) hasCompleteClip = true;
            if (animation.ConstraintTracks != null && animation.ConstraintTracks.Length > 0) hasConstraintClips = true;
            if (animation.DrawOrder != null && animation.DrawOrder.Length > 0) hasDrawOrderClips = true;
        }

        /// <summary>Reconfigure this stack in place for reuse across frames.</summary>
        public ExpressionStack Configure(AnimationData baseAnimation, ExpressionOptions options)
        {
            clipCount = 0;
            hasConstraintClips = false;
            hasDrawOrderClips = false;
            hasCompleteClip = false;
            if (baseAnimation != null) PushClip(baseAnimation, null, 0, 1, LayerMode.Add, false, false, null);
            if (options != null && options.Outgoing != null)
            {
                AnimationLayer o = options.Outgoing;
                PushClip(o.Animation, o.Time, o.ClockOffset, o.Weight, LayerMode.Replace, true, false, options.OutgoingPose);
            }
            IList<AnimationLayer> layers = options != null ? options.Layers : null;
            if (layers != null)
            {
                for (int i = 0; i < layers.Count; i++)
                {
                    AnimationLayer layer = layers[i];
                    PushClip(layer.Animation, layer.Time, layer.ClockOffset, layer.Weight, layer.Mode, false, false, null);
                }
            }
            ExpressionParameter[] parameters = rig.Parameters;
            if (parameters.Length > 0 && (options == null || options.IncludeParameters))
            {
                IDictionary<string, double> input = options != null ? options.Params : null;
                for (int i = 0; i < parameters.Length; i++)
                {
                    ExpressionParameter p = parameters[i];
                    if (!(p.Max > p.Min)) continue;
                    AnimationData animation = FindNonLoopingAnimation(p.Animation);
                    if (animation == null) continue;
                    double value = p.Default;
                    double given;
                    if (input != null && input.TryGetValue(p.Name, out given) && !double.IsNaN(given) && !double.IsInfinity(given)) value = given;
                    // "At its default" within a millionth of the range, so rest keys never undo an expression's swap.
                    bool atDefault = Math.Abs(value - p.Default) <= Math.Abs(p.Max - p.Min) * 1e-6;
                    PushClip(animation, ParameterTime(p.Min, p.Max, value, animation.Duration), 0, 1, LayerMode.Add, false, atDefault, null);
                }
            }
            return this;
        }

        private void ApplyBonesTo(Skeleton skeleton, BonePose[] pose, double time)
        {
            BoneData[] bones = skeleton.Bones;
            int boneCount = bones.Length;
            for (int i = 0; i < boneCount; i++)
            {
                BoneData b = bones[i];
                BonePose p = pose[i];
                p.X = b.X;
                p.Y = b.Y;
                p.Rotation = b.Rotation;
                p.ScaleX = b.ScaleX;
                p.ScaleY = b.ScaleY;
                p.ShearX = b.ShearX;
                p.ShearY = b.ShearY;
            }
            for (int ci = 0; ci < clipCount; ci++)
            {
                ClipEntry s = clips[ci];
                double weight = s.Weight > 1 ? 1 : s.Weight;
                double sampleTime = s.Time ?? time + s.ClockOffset;
                if (s.Complete)
                {
                    if (s.Poses != null && s.Poses.Length == boneCount)
                    {
                        for (int i = 0; i < boneCount; i++)
                        {
                            BonePose dst = pose[i];
                            BonePose src = s.Poses[i];
                            dst.X = Mix(dst.X, src.X, weight);
                            dst.Y = Mix(dst.Y, src.Y, weight);
                            dst.Rotation = Mix(dst.Rotation, src.Rotation, weight);
                            dst.ShearX = Mix(dst.ShearX, src.ShearX, weight);
                            dst.ShearY = Mix(dst.ShearY, src.ShearY, weight);
                            dst.ScaleX = Mix(dst.ScaleX, src.ScaleX, weight);
                            dst.ScaleY = Mix(dst.ScaleY, src.ScaleY, weight);
                        }
                        continue;
                    }
                    double ct = AnimationSampler.AnimationTime(s.Animation, sampleTime);
                    int slots = boneCount * BoneProp.Count;
                    if (scratchCompleteVals.Length < slots)
                    {
                        scratchCompleteVals = new double[slots];
                        scratchCompleteSet = new bool[slots];
                    }
                    double[] vals = scratchCompleteVals;
                    bool[] set = scratchCompleteSet;
                    Array.Clear(set, 0, slots);
                    Track[] ctracks = s.Animation.Tracks;
                    for (int ti = 0; ti < ctracks.Length; ti++)
                    {
                        Track track = ctracks[ti];
                        if (track.Keys.Length == 0 || (s.Bones != null && !s.Bones.Contains(track.Bone))) continue;
                        int bi = skeleton.FindBoneIndex(track.Bone);
                        if (bi < 0) continue;
                        vals[bi * BoneProp.Count + track.Prop] = AnimationSampler.SampleKeys(track.Keys, ct, 0);
                        set[bi * BoneProp.Count + track.Prop] = true;
                    }
                    for (int i = 0; i < boneCount; i++)
                    {
                        BoneData bone = bones[i];
                        BonePose p = pose[i];
                        int o = i * BoneProp.Count;
                        for (int pi = 0; pi < BoneProp.Count; pi++)
                        {
                            bool scale = pi >= BoneProp.ScaleX;
                            double setup = bone.Setup(pi);
                            double v = set[o + pi] ? vals[o + pi] : (scale ? 1 : 0);
                            double to = scale ? setup * v : setup + v;
                            p.Set(pi, Mix(p.Get(pi), to, weight));
                        }
                    }
                    continue;
                }
                double t = AnimationSampler.AnimationTime(s.Animation, sampleTime);
                Track[] tracks = s.Animation.Tracks;
                for (int ti = 0; ti < tracks.Length; ti++)
                {
                    Track track = tracks[ti];
                    if (track.Keys.Length == 0 || (s.Bones != null && !s.Bones.Contains(track.Bone))) continue;
                    int i = skeleton.FindBoneIndex(track.Bone);
                    if (i < 0) continue;
                    int prop = track.Prop;
                    bool scale = prop >= BoneProp.ScaleX;
                    double value = AnimationSampler.SampleKeys(track.Keys, t, scale ? 1 : 0);
                    BonePose p = pose[i];
                    if (s.Mode == LayerMode.Replace)
                    {
                        double setup = bones[i].Setup(prop);
                        p.Set(prop, Mix(p.Get(prop), scale ? setup * value : setup + value, weight));
                    }
                    else if (scale)
                    {
                        p.Set(prop, p.Get(prop) * Mix(1, value, weight));
                    }
                    else
                    {
                        p.Set(prop, p.Get(prop) + value * weight);
                    }
                }
            }
        }

        /// <summary>Write this stack's local bone poses into the skeleton and update world transforms.</summary>
        public void ApplyBones(Skeleton skeleton, double time)
        {
            ApplyBonesTo(skeleton, skeleton.Pose, time);
            skeleton.UpdateWorldTransforms();
        }

        /// <summary>Sample this stack's local bone poses into `output` without touching the skeleton.</summary>
        public void SampleBonePose(Skeleton skeleton, double time, BonePose[] output)
        {
            ApplyBonesTo(skeleton, output, time);
        }

        private static ConstraintSample Find(List<ConstraintSample> list, string name)
        {
            for (int i = 0; i < list.Count; i++) if (list[i].Name == name) return list[i];
            return null;
        }

        private void SampleAnimationConstraints(AnimationData animation, double sampleTime, HashSet<string> maskBones, double weight, List<ConstraintSample> result)
        {
            ConstraintTrack[] tracks = animation.ConstraintTracks;
            if (tracks == null || tracks.Length == 0) return;
            double t = AnimationSampler.AnimationTime(animation, sampleTime);
            for (int ti = 0; ti < tracks.Length; ti++)
            {
                ConstraintTrack track = tracks[ti];
                IkData ikData = null;
                FollowConstraintData follow = null;
                if (track.Prop == ConstraintProp.Mix) ik.TryGetValue(track.Constraint, out ikData);
                else follows.TryGetValue(track.Constraint, out follow);
                string[] bones = ikData != null ? ikData.Bones : follow != null ? follow.Bones : null;
                if (bones == null) continue;
                if (maskBones != null)
                {
                    bool maskedOut = false;
                    for (int bi = 0; bi < bones.Length; bi++)
                    {
                        if (!maskBones.Contains(bones[bi]))
                        {
                            maskedOut = true;
                            break;
                        }
                    }
                    if (maskedOut) continue;
                }
                ConstraintSample state = Find(result, track.Constraint);
                if (state == null)
                {
                    state = new ConstraintSample { Name = track.Constraint };
                    result.Add(state);
                }
                double? value = AnimationSampler.SampleMix(track.Keys, t);
                if (value.HasValue)
                {
                    double setup = track.Prop == ConstraintProp.Mix ? ikData.Mix : follow.Mix[track.Prop - 1];
                    state.Mixes[track.Prop] = Mix(state.Mixes[track.Prop] ?? setup, value.Value, weight);
                }
                if (ikData != null && weight >= 0.5)
                {
                    int? bend = AnimationSampler.SampleIkBend(track.Flags, t);
                    bool? stretch = AnimationSampler.SampleIkStretch(track.Flags, t);
                    bool? compress = AnimationSampler.SampleIkCompress(track.Flags, t);
                    if (bend.HasValue) state.Bend = bend;
                    if (stretch.HasValue) state.Stretch = stretch;
                    if (compress.HasValue) state.Compress = compress;
                }
            }
        }

        /// <summary>The blended constraint mixes and IK flags at `time`, one entry per constraint any clip keys.</summary>
        public List<ConstraintSample> ConstraintSamples(double time)
        {
            if ((!hasConstraintClips && !hasCompleteClip) || (ik.Count == 0 && follows.Count == 0)) return EmptyConstraints;
            List<ConstraintSample> result = scratchConstraints;
            result.Clear();
            for (int ci = 0; ci < clipCount; ci++)
            {
                ClipEntry s = clips[ci];
                double weight = s.Weight > 1 ? 1 : s.Weight;
                double sampleTime = s.Time ?? time + s.ClockOffset;
                if (s.Complete)
                {
                    List<ConstraintSample> outgoing = scratchOutgoing;
                    outgoing.Clear();
                    SampleAnimationConstraints(s.Animation, sampleTime, s.Bones, 1, outgoing);
                    if (result.Count == 0 && outgoing.Count == 0) continue;
                    // Names already in the result first, then the outgoing clip's own, as the TS Set does.
                    for (int i = 0; i < outgoing.Count; i++)
                    {
                        if (Find(result, outgoing[i].Name) == null) result.Add(new ConstraintSample { Name = outgoing[i].Name });
                    }
                    for (int i = 0; i < result.Count; i++)
                    {
                        ConstraintSample from = result[i];
                        ConstraintSample to = Find(outgoing, from.Name);
                        IkData ikData;
                        FollowConstraintData follow;
                        if (ik.TryGetValue(from.Name, out ikData))
                        {
                            double? toMix = to != null ? to.Mixes[ConstraintProp.Mix] : null;
                            from.Mixes[ConstraintProp.Mix] = Mix(from.Mixes[ConstraintProp.Mix] ?? ikData.Mix, toMix ?? ikData.Mix, weight);
                            if (weight >= 0.5)
                            {
                                from.Bend = (to != null ? to.Bend : null) ?? ikData.Bend;
                                from.Stretch = (to != null ? to.Stretch : null) ?? ikData.Stretch;
                                from.Compress = (to != null ? to.Compress : null) ?? ikData.Compress;
                            }
                        }
                        else if (follows.TryGetValue(from.Name, out follow))
                        {
                            for (int pi = 0; pi < ConstraintProp.FollowCount; pi++)
                            {
                                int prop = pi + 1;
                                double? toMix = to != null ? to.Mixes[prop] : null;
                                from.Mixes[prop] = Mix(from.Mixes[prop] ?? follow.Mix[pi], toMix ?? follow.Mix[pi], weight);
                            }
                        }
                    }
                    continue;
                }
                SampleAnimationConstraints(s.Animation, sampleTime, s.Bones, weight, result);
            }
            return result;
        }

        /// <summary>A layer's visibility and colour at `time` after every clip in the stack.</summary>
        public void LayerState(string name, double time, bool visible, double[] color, LayerState output)
        {
            LayerStateSampler.Sample(null, name, time, visible, color, output);
            LayerState next = scratchLayerState;
            for (int ci = 0; ci < clipCount; ci++)
            {
                ClipEntry s = clips[ci];
                if (s.AtRest) continue;
                AnimationData animation = s.Layers == null || s.Layers.Contains(name) ? s.Animation : null;
                if (!s.Complete && (animation == null || animation.FindLayerTrack(name) == null)) continue;
                double weight = s.Weight > 1 ? 1 : s.Weight;
                double sampleTime = s.Time ?? time + s.ClockOffset;
                LayerStateSampler.Sample(animation, name, sampleTime, s.Complete ? visible : output.Visible, s.Complete ? color : output.Color, next);
                if (weight >= 0.5) output.Visible = next.Visible;
                for (int i = 0; i < 4; i++) output.Color[i] = Mix(output.Color[i], next.Color[i], weight);
            }
        }

        private static bool DeformMatchesLength(DeformTrack track, int length)
        {
            DeformKey[] keys = track.Keys;
            if (keys.Length == 0) return false;
            for (int i = 0; i < keys.Length; i++)
            {
                if (keys[i].Offsets.Length != length) return false;
            }
            return true;
        }

        private static float[] Scratch(Dictionary<int, float[]> pool, int len)
        {
            float[] buffer;
            if (!pool.TryGetValue(len, out buffer))
            {
                buffer = new float[len];
                pool[len] = buffer;
            }
            return buffer;
        }

        /// <summary>A layer's blended deform offsets at `time`. Returns false (and leaves `output` alone) when no clip deforms it.</summary>
        public bool Deform(string name, double time, float[] output)
        {
            bool found = false;
            float[] next = null;
            int len = output.Length;
            for (int ci = 0; ci < clipCount; ci++)
            {
                ClipEntry s = clips[ci];
                DeformTrack track = s.Layers == null || s.Layers.Contains(name) ? s.Animation.FindDeformTrack(name) : null;
                double weight = s.Weight > 1 ? 1 : s.Weight;
                if (track == null || !DeformMatchesLength(track, len))
                {
                    if (!s.Complete || !found) continue;
                    for (int i = 0; i < len; i++) output[i] = (float)Mix(output[i], 0, weight);
                    continue;
                }
                if (next == null) next = Scratch(scratchDeforms, len);
                double sampleTime = s.Time ?? time + s.ClockOffset;
                if (!DeformSampler.SampleLayer(s.Animation, name, sampleTime, next)) continue;
                if (!found) Array.Clear(output, 0, len);
                found = true;
                if (s.Mode == LayerMode.Add)
                {
                    for (int i = 0; i < len; i++) output[i] = (float)(output[i] + next[i] * weight);
                }
                else
                {
                    for (int i = 0; i < len; i++) output[i] = (float)Mix(output[i], next[i], weight);
                }
            }
            return found;
        }

        /// <summary>A warp cage's blended control-point deltas at `time`. Returns false when no clip keys it.</summary>
        public bool Warp(string name, double time, float[] output)
        {
            bool found = false;
            float[] next = null;
            int len = output.Length;
            WarpDeformerData def;
            warps.TryGetValue(name, out def);
            for (int ci = 0; ci < clipCount; ci++)
            {
                ClipEntry s = clips[ci];
                bool maskedOut = false;
                if (s.Layers != null && def != null)
                {
                    for (int li = 0; li < def.Layers.Length; li++)
                    {
                        if (!s.Layers.Contains(def.Layers[li]))
                        {
                            maskedOut = true;
                            break;
                        }
                    }
                }
                WarpTrack track = null;
                if (!maskedOut && s.Animation.Warps != null) s.Animation.Warps.TryGetValue(name, out track);
                double weight = s.Weight > 1 ? 1 : s.Weight;
                bool valid = false;
                if (track != null && track.Keys.Length > 0)
                {
                    valid = true;
                    for (int ki = 0; ki < track.Keys.Length; ki++)
                    {
                        if (track.Keys[ki].Deltas.Length != len)
                        {
                            valid = false;
                            break;
                        }
                    }
                }
                if (!valid)
                {
                    if (!s.Complete || !found) continue;
                    for (int i = 0; i < len; i++) output[i] = (float)Mix(output[i], 0, weight);
                    continue;
                }
                if (next == null) next = Scratch(scratchWarps, len);
                double sampleTime = s.Time ?? time + s.ClockOffset;
                if (!WarpEvaluator.SampleAnimationWarp(s.Animation, name, sampleTime, next)) continue;
                if (!found) Array.Clear(output, 0, len);
                found = true;
                if (s.Mode == LayerMode.Add)
                {
                    for (int i = 0; i < len; i++) output[i] = (float)(output[i] + next[i] * weight);
                }
                else
                {
                    for (int i = 0; i < len; i++) output[i] = (float)Mix(output[i], next[i], weight);
                }
            }
            return found;
        }

        /// <summary>The draw order at `time`, or null for the rig's own order. Masked clips permute only their own layers.</summary>
        public string[] DrawOrder(double time)
        {
            if (!hasDrawOrderClips && !hasCompleteClip) return null;
            string[] order = null;
            for (int ci = 0; ci < clipCount; ci++)
            {
                ClipEntry s = clips[ci];
                double weight = s.Weight > 1 ? 1 : s.Weight;
                if (weight < 0.5 || s.AtRest) continue;
                double sampleTime = s.Time ?? time + s.ClockOffset;
                string[] keyed = LayerStateSampler.SampleDrawOrder(s.Animation, sampleTime);
                if (s.Complete) order = null;
                if (keyed == null) continue;
                if (s.Layers == null)
                {
                    order = keyed;
                }
                else
                {
                    // Keep all unmasked positions fixed; only permute the selected entries.
                    var selected = new List<string>();
                    for (int i = 0; i < keyed.Length; i++) if (s.Layers.Contains(keyed[i])) selected.Add(keyed[i]);
                    if (order == null)
                    {
                        if (rigLayerNames == null)
                        {
                            rigLayerNames = new string[rig.Layers.Length];
                            for (int i = 0; i < rigLayerNames.Length; i++) rigLayerNames[i] = rig.Layers[i].Name;
                        }
                        order = rigLayerNames;
                    }
                    var permuted = new string[order.Length];
                    int next = 0;
                    for (int i = 0; i < order.Length; i++)
                    {
                        if (s.Layers.Contains(order[i]))
                        {
                            permuted[i] = next < selected.Count ? selected[next] : order[i];
                            next++;
                        }
                        else permuted[i] = order[i];
                    }
                    order = permuted;
                }
            }
            return order;
        }
    }
}

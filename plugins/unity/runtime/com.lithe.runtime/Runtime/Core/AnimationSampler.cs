using System;

namespace Lithe.Core
{
    /// <summary>Key sampling and plain (single clip) animation posing. Port of src/core/animation.ts and constraintTracks.ts.</summary>
    public static class AnimationSampler
    {
        /// <summary>
        /// Eased progress for a curve. `t` is 0..1 linear progress between two keys; the result may
        /// overshoot 0..1 for a bezier. 'stepped' returns 0 for t below 1.
        /// </summary>
        public static double EvalCurve(ref Curve curve, double t)
        {
            if (curve.Type == CurveType.Linear) return t;
            if (curve.Type == CurveType.Stepped) return t < 1 ? 0 : 1;
            if (t <= 0) return 0;
            if (t >= 1) return 1;
            double x1 = curve.X1;
            double y1 = curve.Y1;
            double x2 = curve.X2;
            double y2 = curve.Y2;
            double cx = 3 * x1;
            double bx = 3 * (x2 - x1) - cx;
            double ax = 1 - cx - bx;
            double cy = 3 * y1;
            double by = 3 * (y2 - y1) - cy;
            double ay = 1 - cy - by;

            double s = t;
            bool solved = false;
            for (int i = 0; i < 8; i++)
            {
                double err = ((ax * s + bx) * s + cx) * s - t;
                if (err > -1e-7 && err < 1e-7)
                {
                    solved = true;
                    break;
                }
                double d = (3 * ax * s + 2 * bx) * s + cx;
                if (d > -1e-6 && d < 1e-6) break;
                s -= err / d;
                if (s < 0 || s > 1) break;
            }
            if (!solved)
            {
                double lo = 0;
                double hi = 1;
                s = t;
                for (int i = 0; i < 60; i++)
                {
                    double xs = ((ax * s + bx) * s + cx) * s;
                    double err = xs - t;
                    if (err > -1e-7 && err < 1e-7) break;
                    if (xs < t) lo = s;
                    else hi = s;
                    s = (lo + hi) * 0.5;
                }
            }
            return ((ay * s + by) * s + cy) * s;
        }

        /// <summary>
        /// Sample a sorted key list at `time`. Before the first key returns the first value, after
        /// the last the last value. An empty list returns `fallback`.
        /// </summary>
        public static double SampleKeys(Keyframe[] keys, double time, double fallback)
        {
            int n = keys.Length;
            if (n == 0) return fallback;
            if (time <= keys[0].T) return keys[0].V;
            if (time >= keys[n - 1].T) return keys[n - 1].V;
            int lo = 0;
            int hi = n - 1;
            while (hi - lo > 1)
            {
                int mid = (lo + hi) >> 1;
                if (keys[mid].T <= time) lo = mid;
                else hi = mid;
            }
            double span = keys[lo + 1].T - keys[lo].T;
            if (span <= 0) return keys[lo + 1].V;
            double e = EvalCurve(ref keys[lo].Curve, (time - keys[lo].T) / span);
            return keys[lo].V + (keys[lo + 1].V - keys[lo].V) * e;
        }

        /// <summary>A clip's local time: looping clips wrap into [0, duration), one-shots clamp to [0, duration].</summary>
        public static double AnimationTime(AnimationData anim, double time)
        {
            if (anim.Duration <= 0) return 0;
            if (anim.Loop) return ((time % anim.Duration) + anim.Duration) % anim.Duration;
            return Math.Min(Math.Max(time, 0), anim.Duration);
        }

        /// <summary>A constraint mix at `t`, or null before the track's first key (the setup value applies).</summary>
        public static double? SampleMix(Keyframe[] keys, double t)
        {
            if (keys != null && keys.Length > 0 && t >= keys[0].T) return SampleKeys(keys, t, 0);
            return null;
        }

        private static int FlagIndex(IkFlagKey[] keys, double t)
        {
            int lo = 0, hi = keys.Length;
            while (lo < hi)
            {
                int mid = (lo + hi) >> 1;
                if (keys[mid].T <= t) lo = mid + 1;
                else hi = mid;
            }
            return lo - 1;
        }

        /// <summary>The latest keyed bend at or before `t`, or null when none is in effect.</summary>
        public static int? SampleIkBend(IkFlagKey[] keys, double t)
        {
            if (keys == null || keys.Length == 0) return null;
            for (int i = FlagIndex(keys, t); i >= 0; i--) if (keys[i].Bend.HasValue) return keys[i].Bend;
            return null;
        }

        public static bool? SampleIkStretch(IkFlagKey[] keys, double t)
        {
            if (keys == null || keys.Length == 0) return null;
            for (int i = FlagIndex(keys, t); i >= 0; i--) if (keys[i].Stretch.HasValue) return keys[i].Stretch;
            return null;
        }

        public static bool? SampleIkCompress(IkFlagKey[] keys, double t)
        {
            if (keys == null || keys.Length == 0) return null;
            for (int i = FlagIndex(keys, t); i >= 0; i--) if (keys[i].Compress.HasValue) return keys[i].Compress;
            return null;
        }

        /// <summary>
        /// Pose the skeleton from one animation at `time`: reset to setup, apply each track relative to
        /// setup (added for rotation / x / y / shear, multiplied for scale), update world transforms.
        /// Tracks naming unknown bones are ignored.
        /// </summary>
        public static void ApplyAnimation(Skeleton skeleton, AnimationData anim, double time)
        {
            double t = AnimationTime(anim, time);
            skeleton.SetToSetupPose();
            Track[] tracks = anim.Tracks;
            BonePose[] poses = skeleton.Pose;
            for (int i = 0; i < tracks.Length; i++)
            {
                Keyframe[] keys = tracks[i].Keys;
                if (keys.Length == 0) continue;
                int idx = skeleton.FindBoneIndex(tracks[i].Bone);
                if (idx < 0) continue;
                BonePose pose = poses[idx];
                switch (tracks[i].Prop)
                {
                    case BoneProp.Rotation: pose.Rotation += SampleKeys(keys, t, 0); break;
                    case BoneProp.X: pose.X += SampleKeys(keys, t, 0); break;
                    case BoneProp.Y: pose.Y += SampleKeys(keys, t, 0); break;
                    case BoneProp.ShearX: pose.ShearX += SampleKeys(keys, t, 0); break;
                    case BoneProp.ShearY: pose.ShearY += SampleKeys(keys, t, 0); break;
                    case BoneProp.ScaleX: pose.ScaleX *= SampleKeys(keys, t, 1); break;
                    case BoneProp.ScaleY: pose.ScaleY *= SampleKeys(keys, t, 1); break;
                }
            }
            skeleton.UpdateWorldTransforms();
        }
    }
}

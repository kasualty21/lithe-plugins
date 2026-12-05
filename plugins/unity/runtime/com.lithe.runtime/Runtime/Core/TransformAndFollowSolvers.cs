using System;
using System.Collections.Generic;

namespace Lithe.Core
{
    /// <summary>
    /// Transform constraints: a bone follows a target "as if rigidly attached since setup".
    /// Port of src/core/transformConstraint.ts.
    /// </summary>
    public sealed class TransformSolver
    {
        private readonly Skeleton skeleton;
        public readonly int Count;
        private readonly int[] bone;
        private readonly int[] target;
        private readonly int[] parentOf;
        private readonly double[] rotate;
        private readonly double[] translate;
        private readonly double[] scale;
        /// <summary>Per constraint, 6 numbers: inverse(S(T)) * S(B).</summary>
        private readonly double[] offset;
        private readonly double[] g = new double[6];

        public TransformSolver(Skeleton skeleton, TransformConstraintData[] constraints)
        {
            this.skeleton = skeleton;
            parentOf = skeleton.ParentIndex;
            int n = constraints.Length;
            Count = n;
            bone = new int[n];
            target = new int[n];
            rotate = new double[n];
            translate = new double[n];
            scale = new double[n];
            offset = new double[n * 6];
            var used = new Dictionary<int, string>();
            for (int k = 0; k < n; k++)
            {
                TransformConstraintData c = constraints[k];
                int b = skeleton.FindBoneIndex(c.Bone);
                if (b < 0) throw new InvalidOperationException("Transform constraint \"" + c.Name + "\": unknown bone \"" + c.Bone + "\"");
                int t = skeleton.FindBoneIndex(c.Target);
                if (t < 0) throw new InvalidOperationException("Transform constraint \"" + c.Name + "\": unknown target bone \"" + c.Target + "\"");
                if (b == t) throw new InvalidOperationException("Transform constraint \"" + c.Name + "\": bone and target are both \"" + c.Bone + "\"");
                for (int cur = t; cur >= 0; cur = parentOf[cur])
                {
                    if (cur == b) throw new InvalidOperationException("Transform constraint \"" + c.Name + "\": target \"" + c.Target + "\" must not be a descendant of bone \"" + c.Bone + "\"");
                }
                string other;
                if (used.TryGetValue(b, out other))
                {
                    throw new InvalidOperationException("Transform constraint \"" + c.Name + "\": bone \"" + c.Bone + "\" is already constrained by transform constraint \"" + other + "\"");
                }
                used[b] = c.Name;
                bone[k] = b;
                target[k] = t;
                rotate[k] = c.Rotate;
                translate[k] = c.Translate;
                scale[k] = c.Scale;
                double[] m = Mat2D.Multiply(Mat2D.Invert(skeleton.SetupWorld[t]), skeleton.SetupWorld[b]);
                for (int i = 0; i < 6; i++) offset[k * 6 + i] = m[i];
            }
        }

        public void Solve()
        {
            for (int k = 0; k < Count; k++) SolveOne(k);
        }

        /// <summary>Apply constraint k: scale, then rotate, then translate, each by its own mix.</summary>
        public void SolveOne(int k)
        {
            Skeleton sk = skeleton;
            double[][] world = sk.World;
            double ms = scale[k];
            double mr = rotate[k];
            double mt = translate[k];
            if (ms == 0 && mr == 0 && mt == 0) return;
            int b = bone[k];
            double[] tw = world[target[k]];
            int o = k * 6;
            double m0 = offset[o];
            double m1 = offset[o + 1];
            double m2 = offset[o + 2];
            double m3 = offset[o + 3];
            double m4 = offset[o + 4];
            double m5 = offset[o + 5];
            // G = W(T) * offset
            g[0] = tw[0] * m0 + tw[2] * m1;
            g[1] = tw[1] * m0 + tw[3] * m1;
            g[2] = tw[0] * m2 + tw[2] * m3;
            g[3] = tw[1] * m2 + tw[3] * m3;
            g[4] = tw[0] * m4 + tw[2] * m5 + tw[4];
            g[5] = tw[1] * m4 + tw[3] * m5 + tw[5];
            BonePose pose = sk.Pose[b];
            double[] w = world[b];
            int parent = parentOf[b];

            if (ms > 0)
            {
                double gx = Mat2D.Hypot(g[0], g[1]);
                double gy = Mat2D.Hypot(g[2], g[3]);
                double cx = Mat2D.Hypot(w[0], w[1]);
                double cy = Mat2D.Hypot(w[2], w[3]);
                if (cx >= 1e-12) pose.ScaleX *= 1 + (gx / cx - 1) * ms;
                if (cy >= 1e-12) pose.ScaleY *= 1 + (gy / cy - 1) * ms;
                sk.UpdateWorldFrom(b);
            }
            if (mr > 0)
            {
                double delta = Mat2D.Wrap((Math.Atan2(g[1], g[0]) - Math.Atan2(w[1], w[0])) * Mat2D.RadToDeg);
                if (parent >= 0)
                {
                    double[] pw = world[parent];
                    if (pw[0] * pw[3] - pw[1] * pw[2] < 0) delta = -delta;
                }
                pose.Rotation += delta * mr;
                sk.UpdateWorldFrom(b);
            }
            if (mt > 0)
            {
                double nx = w[4] + (g[4] - w[4]) * mt;
                double ny = w[5] + (g[5] - w[5]) * mt;
                if (parent < 0)
                {
                    pose.X = nx;
                    pose.Y = ny;
                }
                else
                {
                    double[] pw = world[parent];
                    double det = pw[0] * pw[3] - pw[1] * pw[2];
                    if (det != 0)
                    {
                        double id = 1 / det;
                        double dx = nx - pw[4];
                        double dy = ny - pw[5];
                        pose.X = (pw[3] * dx - pw[2] * dy) * id;
                        pose.Y = (-pw[1] * dx + pw[0] * dy) * id;
                    }
                }
                sk.UpdateWorldFrom(b);
            }
        }
    }

    /// <summary>
    /// Follow constraints: pull bones' world transform part of the way towards a target's world
    /// transform plus offsets, with one mix per component. Port of src/core/follow.ts.
    /// </summary>
    public sealed class FollowSolver
    {
        private readonly Skeleton skeleton;
        public readonly int Count;
        private readonly int[][] bones;
        private readonly int[] target;
        private readonly int[] parentOf;
        private readonly bool[] skip;
        private readonly double[] offset; // per constraint: rotation, x, y, scaleX, scaleY, shearY
        private readonly double[] mix; // per constraint: rotate, x, y, scaleX, scaleY, shearY
        private readonly double[] setupMix;

        public FollowSolver(Skeleton skeleton, FollowConstraintData[] follows)
        {
            this.skeleton = skeleton;
            parentOf = skeleton.ParentIndex;
            int n = follows.Length;
            Count = n;
            bones = new int[n][];
            target = new int[n];
            skip = new bool[n];
            offset = new double[n * 6];
            mix = new double[n * 6];
            for (int k = 0; k < n; k++)
            {
                FollowConstraintData c = follows[k];
                if (c.Bones == null || c.Bones.Length < 1)
                {
                    throw new InvalidOperationException("Follow constraint \"" + c.Name + "\": \"bones\" must list at least one bone");
                }
                var chain = new int[c.Bones.Length];
                for (int i = 0; i < chain.Length; i++)
                {
                    chain[i] = skeleton.FindBoneIndex(c.Bones[i]);
                    if (chain[i] < 0) throw new InvalidOperationException("Follow constraint \"" + c.Name + "\": unknown bone \"" + c.Bones[i] + "\"");
                }
                int t = skeleton.FindBoneIndex(c.Target);
                if (t < 0) throw new InvalidOperationException("Follow constraint \"" + c.Name + "\": unknown target bone \"" + c.Target + "\"");
                for (int cur = t; cur >= 0; cur = parentOf[cur])
                {
                    if (Array.IndexOf(chain, cur) >= 0)
                    {
                        throw new InvalidOperationException("Follow constraint \"" + c.Name + "\": target \"" + c.Target + "\" must not be one of the constrained bones or under one");
                    }
                }
                bones[k] = chain;
                target[k] = t;
                skip[k] = c.Local || c.Relative;
                for (int i = 0; i < 6; i++)
                {
                    offset[k * 6 + i] = c.Offset[i];
                    mix[k * 6 + i] = c.Mix[i];
                }
            }
            setupMix = (double[])mix.Clone();
        }

        /// <summary>Set one mix component (0 = rotate, x, y, scaleX, scaleY, 5 = shearY) of constraint k.</summary>
        public void SetMix(int k, int component, double value)
        {
            mix[k * 6 + component] = value;
        }

        public void ResetMixes()
        {
            Array.Copy(setupMix, mix, mix.Length);
        }

        public void Solve()
        {
            for (int k = 0; k < Count; k++) SolveOne(k);
        }

        /// <summary>Apply constraint k to every bone it lists: rotation, position, scale, then shear.</summary>
        public void SolveOne(int k)
        {
            if (skip[k]) return;
            Skeleton sk = skeleton;
            double[][] world = sk.World;
            int o = k * 6;
            double mr = mix[o];
            double mx = mix[o + 1];
            double my = mix[o + 2];
            double msx = mix[o + 3];
            double msy = mix[o + 4];
            double msh = mix[o + 5];
            if (mr == 0 && mx == 0 && my == 0 && msx == 0 && msy == 0 && msh == 0) return;
            double[] tw = world[target[k]];
            int[] list = bones[k];
            for (int li = 0; li < list.Length; li++)
            {
                int b = list[li];
                BonePose pose = sk.Pose[b];
                double[] w = world[b];
                int parent = parentOf[b];
                bool mirrored = false;
                if (parent >= 0)
                {
                    double[] pw = world[parent];
                    mirrored = pw[0] * pw[3] - pw[1] * pw[2] < 0;
                }

                if (mr != 0)
                {
                    double delta = Mat2D.Wrap((Math.Atan2(tw[1], tw[0]) - Math.Atan2(w[1], w[0])) * Mat2D.RadToDeg + offset[o]);
                    if (mirrored) delta = -delta;
                    pose.Rotation += delta * mr;
                    sk.UpdateWorldFrom(b);
                }
                if (mx != 0 || my != 0)
                {
                    double ox = offset[o + 1];
                    double oy = offset[o + 2];
                    double gx = tw[0] * ox + tw[2] * oy + tw[4];
                    double gy = tw[1] * ox + tw[3] * oy + tw[5];
                    double nx = w[4] + (gx - w[4]) * mx;
                    double ny = w[5] + (gy - w[5]) * my;
                    if (parent < 0)
                    {
                        pose.X = nx;
                        pose.Y = ny;
                    }
                    else
                    {
                        double[] pw = world[parent];
                        double det = pw[0] * pw[3] - pw[1] * pw[2];
                        if (det != 0)
                        {
                            double id = 1 / det;
                            double dx = nx - pw[4];
                            double dy = ny - pw[5];
                            pose.X = (pw[3] * dx - pw[2] * dy) * id;
                            pose.Y = (-pw[1] * dx + pw[0] * dy) * id;
                        }
                    }
                    sk.UpdateWorldFrom(b);
                }
                if (msx != 0 || msy != 0)
                {
                    if (msx != 0)
                    {
                        double cx = Mat2D.Hypot(w[0], w[1]);
                        if (cx >= 1e-12)
                        {
                            double want = cx + (Mat2D.Hypot(tw[0], tw[1]) + offset[o + 3] - cx) * msx;
                            pose.ScaleX *= want / cx;
                        }
                    }
                    if (msy != 0)
                    {
                        double cy = Mat2D.Hypot(w[2], w[3]);
                        if (cy >= 1e-12)
                        {
                            double want = cy + (Mat2D.Hypot(tw[2], tw[3]) + offset[o + 4] - cy) * msy;
                            pose.ScaleY *= want / cy;
                        }
                    }
                    sk.UpdateWorldFrom(b);
                }
                if (msh != 0)
                {
                    double tAng = Math.Atan2(tw[3], tw[2]) - Math.Atan2(tw[1], tw[0]);
                    double bAng = Math.Atan2(w[3], w[2]) - Math.Atan2(w[1], w[0]);
                    double delta = Mat2D.Wrap((tAng - bAng) * Mat2D.RadToDeg) + offset[o + 5];
                    if (mirrored) delta = -delta;
                    pose.ShearY += delta * msh;
                    sk.UpdateWorldFrom(b);
                }
            }
        }
    }
}

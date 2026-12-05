using System;
using System.Collections.Generic;

namespace Lithe.Core
{
    /// <summary>
    /// IK constraints: one-bone aim and two-bone law-of-cosines, solved analytically in world
    /// space. Port of src/core/ik.ts (Lithe's own solver).
    /// </summary>
    public sealed class IkSolver
    {
        private readonly Skeleton skeleton;
        public readonly int Count;
        private readonly int[] first;
        private readonly int[] second;
        private readonly int[] target;
        private readonly double[] mix;
        private readonly int[] bend;
        private readonly bool[] scaleFit;
        private readonly bool[] stretch;
        private readonly bool[] compress;
        private readonly bool[] uniform;
        private readonly IkData[] setup;
        private readonly int[] parentOf;

        public IkSolver(Skeleton skeleton, IkData[] ik)
        {
            this.skeleton = skeleton;
            parentOf = skeleton.ParentIndex;
            int n = ik.Length;
            Count = n;
            first = new int[n];
            second = new int[n];
            target = new int[n];
            mix = new double[n];
            bend = new int[n];
            scaleFit = new bool[n];
            stretch = new bool[n];
            compress = new bool[n];
            uniform = new bool[n];
            setup = ik;

            var used = new Dictionary<int, string>();
            for (int k = 0; k < n; k++)
            {
                IkData c = ik[k];
                if (c.Bones == null || c.Bones.Length < 1 || c.Bones.Length > 2)
                {
                    throw new InvalidOperationException("IK constraint \"" + c.Name + "\": \"bones\" must list 1 or 2 bones");
                }
                var chain = new int[c.Bones.Length];
                for (int i = 0; i < chain.Length; i++)
                {
                    chain[i] = skeleton.FindBoneIndex(c.Bones[i]);
                    if (chain[i] < 0) throw new InvalidOperationException("IK constraint \"" + c.Name + "\": unknown bone \"" + c.Bones[i] + "\"");
                }
                int t = skeleton.FindBoneIndex(c.Target);
                if (t < 0) throw new InvalidOperationException("IK constraint \"" + c.Name + "\": unknown target bone \"" + c.Target + "\"");
                for (int i = 0; i < chain.Length; i++)
                {
                    int idx = chain[i];
                    if (!(skeleton.Bones[idx].Length > 0))
                    {
                        throw new InvalidOperationException("IK constraint \"" + c.Name + "\": bone \"" + skeleton.Bones[idx].Name + "\" must have length > 0");
                    }
                    string other;
                    if (used.TryGetValue(idx, out other))
                    {
                        throw new InvalidOperationException("IK constraint \"" + c.Name + "\": bone \"" + skeleton.Bones[idx].Name + "\" is already used by IK constraint \"" + other + "\"");
                    }
                }
                if (chain.Length == 2 && parentOf[chain[1]] != chain[0])
                {
                    throw new InvalidOperationException("IK constraint \"" + c.Name + "\": second bone \"" + c.Bones[1] + "\" must be a direct child of the first \"" + c.Bones[0] + "\"");
                }
                for (int cur = t; cur >= 0; cur = parentOf[cur])
                {
                    if (Array.IndexOf(chain, cur) >= 0)
                    {
                        throw new InvalidOperationException("IK constraint \"" + c.Name + "\": target \"" + c.Target + "\" must not be a chain bone or a descendant of one");
                    }
                }
                for (int i = 0; i < chain.Length; i++) used[chain[i]] = c.Name;
                first[k] = chain[0];
                second[k] = chain.Length == 2 ? chain[1] : -1;
                target[k] = t;
                mix[k] = c.Mix;
                bend[k] = c.Bend == -1 ? -1 : 1;
                scaleFit[k] = c.FitScale;
                stretch[k] = c.Stretch == true;
                compress[k] = c.Compress == true;
                uniform[k] = c.Uniform;
            }
        }

        /// <summary>Override constraint k's animatable state; a null argument restores that field's setup value.</summary>
        public void SetMix(int k, double? mixValue, int? bendValue, bool? stretchValue, bool? compressValue)
        {
            IkData c = setup[k];
            mix[k] = mixValue ?? c.Mix;
            bend[k] = (bendValue ?? c.Bend) == -1 ? -1 : 1;
            stretch[k] = (stretchValue ?? c.Stretch) == true;
            compress[k] = (compressValue ?? c.Compress) == true;
        }

        public void ResetMixes()
        {
            for (int k = 0; k < Count; k++) SetMix(k, null, null, null, null);
        }

        public void Solve()
        {
            for (int k = 0; k < Count; k++) SolveOne(k);
        }

        /// <summary>Solve constraint k and write the result into the skeleton (world transforms stay current).</summary>
        public void SolveOne(int k)
        {
            Skeleton sk = skeleton;
            double[][] world = sk.World;
            double m = mix[k];
            if (m == 0) return;
            double[] tw = world[target[k]];
            double gx = tw[4];
            double gy = tw[5];
            int p = first[k];
            int c = second[k];
            double[] pw = world[p];
            double ox = pw[4];
            double oy = pw[5];

            if (c < 0)
            {
                double len = sk.Bones[p].Length;
                double dx = gx - ox;
                double dy = gy - oy;
                if (Mat2D.Hypot(dx, dy) < 1e-6) return;
                double cur = Math.Atan2(pw[1] * len, pw[0] * len);
                double desired = Math.Atan2(dy, dx);
                Rotate(p, Mat2D.Wrap((desired - cur) * Mat2D.RadToDeg), m);
                if (stretch[k] || compress[k])
                {
                    double[] w2 = world[p];
                    double wl = Mat2D.Hypot(w2[0], w2[1]) * len;
                    double dist = Mat2D.Hypot(gx - w2[4], gy - w2[5]);
                    if (wl >= 1e-9 && ((stretch[k] && dist > wl) || (compress[k] && dist < wl)))
                    {
                        double f = 1 + (dist / wl - 1) * m;
                        sk.Pose[p].ScaleX *= f;
                        if (uniform[k]) sk.Pose[p].ScaleY *= f;
                        sk.UpdateWorldFrom(p);
                    }
                }
                return;
            }

            double[] cw = world[c];
            double clen = sk.Bones[c].Length;
            double ex = cw[4];
            double ey = cw[5];
            double tpx = cw[0] * clen + ex;
            double tpy = cw[1] * clen + ey;
            double a = Mat2D.Hypot(ex - ox, ey - oy);
            double b = Mat2D.Hypot(tpx - ex, tpy - ey);
            if (a < 1e-9 || b < 1e-9) return;
            double gdx = gx - ox;
            double gdy = gy - oy;
            double gd = Mat2D.Hypot(gdx, gdy);
            if (gd < 1e-6) return;
            if (scaleFit[k])
            {
                // Keep the chain's shape: rotate and uniformly scale it about O so its tip lands on G.
                double tdx = tpx - ox;
                double tdy = tpy - oy;
                double td = Mat2D.Hypot(tdx, tdy);
                if (td < 1e-9) return;
                Rotate(p, Mat2D.Wrap((Math.Atan2(gdy, gdx) - Math.Atan2(tdy, tdx)) * Mat2D.RadToDeg), m);
                double f = 1 + (gd / td - 1) * m;
                sk.Pose[p].ScaleX *= f;
                sk.Pose[p].ScaleY *= f;
                sk.UpdateWorldFrom(p);
                return;
            }
            // Preserve an already seated chain, including straight arms at the reach limit.
            if (Mat2D.Hypot(gx - tpx, gy - tpy) <= 1e-3 && SetupBend(sk, p, c) == bend[k]) return;
            double lo = Math.Abs(a - b) + 1e-4;
            double hi = a + b - 1e-4;
            double d = gd;
            if (d < lo) d = lo;
            if (d > hi) d = hi;
            // Stretching straightens the chain exactly; the scale below then makes up the distance.
            if (stretch[k] && gd > a + b) d = a + b;
            double cosA = (a * a + d * d - b * b) / (2 * a * d);
            if (cosA > 1) cosA = 1;
            else if (cosA < -1) cosA = -1;
            double alpha = Math.Acos(cosA);
            double baseAngle = Math.Atan2(gdy, gdx);
            double jointAngle = bend[k] == 1 ? baseAngle - alpha : baseAngle + alpha;
            double jx = a * Math.Cos(jointAngle);
            double jy = a * Math.Sin(jointAngle);
            double cgx = d * Math.Cos(baseAngle);
            double cgy = d * Math.Sin(baseAngle);
            double childDesired = Math.Atan2(cgy - jy, cgx - jx);
            double parentCur = Math.Atan2(ey - oy, ex - ox);

            Rotate(p, Mat2D.Wrap((jointAngle - parentCur) * Mat2D.RadToDeg), m);
            double[] cw2 = world[c];
            double childCur = Math.Atan2(cw2[1] * clen, cw2[0] * clen);
            Rotate(c, Mat2D.Wrap((childDesired - childCur) * Mat2D.RadToDeg), m);
            if (stretch[k] && gd > a + b)
            {
                double f = 1 + (gd / (a + b) - 1) * m;
                sk.Pose[p].ScaleX *= f;
                if (uniform[k]) sk.Pose[p].ScaleY *= f;
                sk.UpdateWorldFrom(p);
            }
        }

        /// <summary>Add a world-space rotation delta (degrees, scaled by mix) to a bone and refresh world transforms.</summary>
        private void Rotate(int bone, double delta, double m)
        {
            Skeleton sk = skeleton;
            int pi = parentOf[bone];
            double d = delta * m;
            if (pi >= 0)
            {
                double[] pw = sk.World[pi];
                if (pw[0] * pw[3] - pw[1] * pw[2] < 0) d = -d;
            }
            sk.Pose[bone].Rotation += d;
            sk.UpdateWorldFrom(bone);
        }

        /// <summary>
        /// Which bend value matches the side of the line (parent origin to child tip) the middle
        /// joint lies on in the skeleton's CURRENT world pose. 1 when the limb is straight.
        /// </summary>
        public static int SetupBend(Skeleton skeleton, int parent, int child)
        {
            double[] pw = skeleton.World[parent];
            double[] cw = skeleton.World[child];
            double len = skeleton.Bones[child].Length;
            double ox = pw[4];
            double oy = pw[5];
            double gx = cw[0] * len + cw[4] - ox;
            double gy = cw[1] * len + cw[5] - oy;
            double ex = cw[4] - ox;
            double ey = cw[5] - oy;
            double gl = Mat2D.Hypot(gx, gy);
            if (gl < 1e-12) return 1;
            double cross = gx * ey - gy * ex;
            if (Math.Abs(cross) / gl < 1e-6) return 1;
            return cross < 0 ? 1 : -1;
        }
    }
}

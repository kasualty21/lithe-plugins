using System;
using System.Collections.Generic;

namespace Lithe.Core
{
    /// <summary>Mutable local transform of a bone in the current pose.</summary>
    public sealed class BonePose
    {
        public double X, Y, Rotation, ScaleX, ScaleY, ShearX, ShearY;

        public double Get(int prop)
        {
            switch (prop)
            {
                case BoneProp.X: return X;
                case BoneProp.Y: return Y;
                case BoneProp.Rotation: return Rotation;
                case BoneProp.ShearX: return ShearX;
                case BoneProp.ShearY: return ShearY;
                case BoneProp.ScaleX: return ScaleX;
                default: return ScaleY;
            }
        }

        public void Set(int prop, double value)
        {
            switch (prop)
            {
                case BoneProp.X: X = value; break;
                case BoneProp.Y: Y = value; break;
                case BoneProp.Rotation: Rotation = value; break;
                case BoneProp.ShearX: ShearX = value; break;
                case BoneProp.ShearY: ShearY = value; break;
                case BoneProp.ScaleX: ScaleX = value; break;
                default: ScaleY = value; break;
            }
        }
    }

    /// <summary>2D affine helpers on double[6] { a, b, c, d, tx, ty } (see Model.cs for the layout).</summary>
    public static class Mat2D
    {
        public const double DegToRad = Math.PI / 180;
        public const double RadToDeg = 180 / Math.PI;

        public static double[] Identity()
        {
            return new double[] { 1, 0, 0, 1, 0, 0 };
        }

        /// <summary>Returns m1 * m2 (apply m2 first, then m1).</summary>
        public static double[] Multiply(double[] m1, double[] m2)
        {
            return new[]
            {
                m1[0] * m2[0] + m1[2] * m2[1],
                m1[1] * m2[0] + m1[3] * m2[1],
                m1[0] * m2[2] + m1[2] * m2[3],
                m1[1] * m2[2] + m1[3] * m2[3],
                m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
                m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
            };
        }

        public static double[] Invert(double[] m)
        {
            double a = m[0], b = m[1], c = m[2], d = m[3], tx = m[4], ty = m[5];
            double det = a * d - b * c;
            if (det == 0) return Identity();
            double id = 1 / det;
            double ia = d * id;
            double ib = -b * id;
            double ic = -c * id;
            double idd = a * id;
            return new[] { ia, ib, ic, idd, -(ia * tx + ic * ty), -(ib * tx + idd * ty) };
        }

        /// <summary>Local matrix with shear; with zero shear it is translate * rotate * scale.</summary>
        public static double[] FromTRSS(double x, double y, double rotationDeg, double scaleX, double scaleY, double shearXDeg, double shearYDeg)
        {
            if (shearXDeg == 0 && shearYDeg == 0)
            {
                double r = rotationDeg * DegToRad;
                double cos = Math.Cos(r);
                double sin = Math.Sin(r);
                return new[] { cos * scaleX, sin * scaleX, -sin * scaleY, cos * scaleY, x, y };
            }
            double rx = (rotationDeg + shearXDeg) * DegToRad;
            double ry = (rotationDeg + 90 + shearYDeg) * DegToRad;
            return new[] { Math.Cos(rx) * scaleX, Math.Sin(rx) * scaleX, Math.Cos(ry) * scaleY, Math.Sin(ry) * scaleY, x, y };
        }

        /// <summary>The 2x2 matrix a bone's local linear part is multiplied by, given its parent's world and its inherit mode.</summary>
        public static double[] InheritLinear(double[] parent, BoneInherit inherit)
        {
            switch (inherit)
            {
                case BoneInherit.OnlyTranslation:
                    return new double[] { 1, 0, 0, 1, 0, 0 };
                case BoneInherit.NoRotationOrReflection:
                    return new[] { Hypot(parent[0], parent[1]), 0, 0, Hypot(parent[2], parent[3]), 0, 0 };
                case BoneInherit.NoScale:
                case BoneInherit.NoScaleOrReflection:
                {
                    double th = Math.Atan2(parent[1], parent[0]);
                    double c = Math.Cos(th);
                    double s = Math.Sin(th);
                    bool mirrored = inherit == BoneInherit.NoScale && parent[0] * parent[3] - parent[1] * parent[2] < 0;
                    return mirrored ? new[] { c, s, s, -c, 0, 0 } : new[] { c, s, -s, c, 0, 0 };
                }
                default:
                    return new[] { parent[0], parent[1], parent[2], parent[3], 0, 0 };
            }
        }

        /// <summary>World matrix of a bone with local matrix `local` under `parent`, honouring `inherit`.</summary>
        public static double[] ComposeWorld(double[] parent, BoneInherit inherit, double[] local)
        {
            if (inherit == BoneInherit.Normal) return Multiply(parent, local);
            double[] p = InheritLinear(parent, inherit);
            return new[]
            {
                p[0] * local[0] + p[2] * local[1],
                p[1] * local[0] + p[3] * local[1],
                p[0] * local[2] + p[2] * local[3],
                p[1] * local[2] + p[3] * local[3],
                parent[0] * local[4] + parent[2] * local[5] + parent[4],
                parent[1] * local[4] + parent[3] * local[5] + parent[5],
            };
        }

        /// <summary>sqrt(x*x + y*y), like JavaScript's Math.hypot for finite inputs.</summary>
        public static double Hypot(double x, double y)
        {
            return Math.Sqrt(x * x + y * y);
        }

        /// <summary>Wrap an angle in degrees into (-180, 180].</summary>
        public static double Wrap(double a)
        {
            double r = a % 360;
            if (r > 180) r -= 360;
            else if (r <= -180) r += 360;
            return r;
        }
    }

    /// <summary>
    /// Runtime skeleton instance: holds the current pose for a rig. World matrix of a bone =
    /// parentWorld * local for inherit 'normal'; see Mat2D.InheritLinear for the other modes.
    /// </summary>
    public sealed class Skeleton
    {
        public readonly BoneData[] Bones;
        /// <summary>Current local pose, one per bone.</summary>
        public readonly BonePose[] Pose;
        /// <summary>Current world matrices; valid after UpdateWorldTransforms().</summary>
        public readonly double[][] World;
        public readonly double[][] SetupWorld;
        public readonly double[][] BindInverse;
        /// <summary>world[i] * bindInverse[i]; identity at the setup pose.</summary>
        public readonly double[][] Skin;
        public readonly int[] ParentIndex;
        private readonly Dictionary<string, int> indexByName;
        private readonly int[][] subtree;

        /// <summary>Throws if a bone's parent is missing or appears after it. Leaves the skeleton in setup pose, updated.</summary>
        public Skeleton(BoneData[] bones)
        {
            Bones = bones;
            int n = bones.Length;
            ParentIndex = new int[n];
            Pose = new BonePose[n];
            World = new double[n][];
            SetupWorld = new double[n][];
            BindInverse = new double[n][];
            Skin = new double[n][];
            indexByName = new Dictionary<string, int>(StringComparer.Ordinal);
            var children = new List<int>[n];
            for (int i = 0; i < n; i++) children[i] = new List<int>();
            for (int i = 0; i < n; i++)
            {
                BoneData b = bones[i];
                int p = -1;
                if (b.Parent != null)
                {
                    if (!indexByName.TryGetValue(b.Parent, out p))
                    {
                        bool exists = false;
                        for (int k = 0; k < n; k++) if (bones[k].Name == b.Parent) exists = true;
                        throw new InvalidOperationException(exists
                            ? "Bone \"" + b.Name + "\" appears before its parent \"" + b.Parent + "\""
                            : "Bone \"" + b.Name + "\" has missing parent \"" + b.Parent + "\"");
                    }
                    children[p].Add(i);
                }
                ParentIndex[i] = p;
                indexByName[b.Name] = i;
                double[] local = Mat2D.FromTRSS(b.X, b.Y, b.Rotation, b.ScaleX, b.ScaleY, b.ShearX, b.ShearY);
                double[] w = p < 0 ? local : Mat2D.ComposeWorld(SetupWorld[p], b.Inherit, local);
                SetupWorld[i] = w;
                BindInverse[i] = Mat2D.Invert(w);
                Pose[i] = new BonePose { X = b.X, Y = b.Y, Rotation = b.Rotation, ScaleX = b.ScaleX, ScaleY = b.ScaleY, ShearX = b.ShearX, ShearY = b.ShearY };
                World[i] = new[] { w[0], w[1], w[2], w[3], w[4], w[5] };
                Skin[i] = Mat2D.Identity();
            }
            // Subtree lists bottom-up in ascending bone-index order (parents always precede children).
            subtree = new int[n][];
            var lists = new List<int>[n];
            for (int i = n - 1; i >= 0; i--)
            {
                var list = new List<int> { i };
                List<int> ch = children[i];
                for (int k = 0; k < ch.Count; k++) list.AddRange(lists[ch[k]]);
                if (ch.Count > 1) list.Sort();
                lists[i] = list;
            }
            for (int i = 0; i < n; i++) subtree[i] = lists[i].ToArray();
            SetToSetupPose();
            UpdateWorldTransforms();
        }

        /// <summary>Index of a bone by name; throws if not found.</summary>
        public int BoneIndex(string name)
        {
            int idx = FindBoneIndex(name);
            if (idx >= 0) return idx;
            throw new KeyNotFoundException("Bone not found: \"" + name + "\"");
        }

        /// <summary>Index of a bone by name, or -1 if not found.</summary>
        public int FindBoneIndex(string name)
        {
            int idx;
            return name != null && indexByName.TryGetValue(name, out idx) ? idx : -1;
        }

        /// <summary>Reset every bone's local pose to its setup values (does not update world).</summary>
        public void SetToSetupPose()
        {
            for (int i = 0; i < Bones.Length; i++)
            {
                BoneData b = Bones[i];
                BonePose p = Pose[i];
                p.X = b.X;
                p.Y = b.Y;
                p.Rotation = b.Rotation;
                p.ScaleX = b.ScaleX;
                p.ScaleY = b.ScaleY;
                p.ShearX = b.ShearX;
                p.ShearY = b.ShearY;
            }
        }

        private void UpdateBoneWorld(int i)
        {
            BonePose p = Pose[i];
            double la, lb, lc, ld;
            if (p.ShearX == 0 && p.ShearY == 0)
            {
                double r = p.Rotation * Mat2D.DegToRad;
                double cos = Math.Cos(r);
                double sin = Math.Sin(r);
                la = cos * p.ScaleX;
                lb = sin * p.ScaleX;
                lc = -sin * p.ScaleY;
                ld = cos * p.ScaleY;
            }
            else
            {
                double rx = (p.Rotation + p.ShearX) * Mat2D.DegToRad;
                double ry = (p.Rotation + 90 + p.ShearY) * Mat2D.DegToRad;
                la = Math.Cos(rx) * p.ScaleX;
                lb = Math.Sin(rx) * p.ScaleX;
                lc = Math.Cos(ry) * p.ScaleY;
                ld = Math.Sin(ry) * p.ScaleY;
            }
            double ltx = p.X;
            double lty = p.Y;

            double wa, wb, wc, wd, wtx, wty;
            int pi = ParentIndex[i];
            if (pi < 0)
            {
                wa = la;
                wb = lb;
                wc = lc;
                wd = ld;
                wtx = ltx;
                wty = lty;
            }
            else
            {
                double[] pw = World[pi];
                double p0 = pw[0], p1 = pw[1], p2 = pw[2], p3 = pw[3];
                BoneInherit inherit = Bones[i].Inherit;
                if (inherit == BoneInherit.Normal)
                {
                    wa = p0 * la + p2 * lb;
                    wb = p1 * la + p3 * lb;
                    wc = p0 * lc + p2 * ld;
                    wd = p1 * lc + p3 * ld;
                }
                else if (inherit == BoneInherit.OnlyTranslation)
                {
                    wa = la;
                    wb = lb;
                    wc = lc;
                    wd = ld;
                }
                else if (inherit == BoneInherit.NoRotationOrReflection)
                {
                    double sx = Mat2D.Hypot(p0, p1);
                    double sy = Mat2D.Hypot(p2, p3);
                    wa = sx * la;
                    wb = sy * lb;
                    wc = sx * lc;
                    wd = sy * ld;
                }
                else
                {
                    double th = Math.Atan2(p1, p0);
                    double c = Math.Cos(th);
                    double s = Math.Sin(th);
                    bool mirrored = inherit == BoneInherit.NoScale && p0 * p3 - p1 * p2 < 0;
                    double ia = c, ib = s, ic = mirrored ? s : -s, id = mirrored ? -c : c;
                    wa = ia * la + ic * lb;
                    wb = ib * la + id * lb;
                    wc = ia * lc + ic * ld;
                    wd = ib * lc + id * ld;
                }
                wtx = p0 * ltx + p2 * lty + pw[4];
                wty = p1 * ltx + p3 * lty + pw[5];
            }

            double[] dst = World[i];
            dst[0] = wa;
            dst[1] = wb;
            dst[2] = wc;
            dst[3] = wd;
            dst[4] = wtx;
            dst[5] = wty;

            double[] bi = BindInverse[i];
            double[] sd = Skin[i];
            sd[0] = wa * bi[0] + wc * bi[1];
            sd[1] = wb * bi[0] + wd * bi[1];
            sd[2] = wa * bi[2] + wc * bi[3];
            sd[3] = wb * bi[2] + wd * bi[3];
            sd[4] = wa * bi[4] + wc * bi[5] + wtx;
            sd[5] = wb * bi[4] + wd * bi[5] + wty;
        }

        /// <summary>Recompute World and Skin from Pose for every bone.</summary>
        public void UpdateWorldTransforms()
        {
            for (int i = 0; i < Bones.Length; i++) UpdateBoneWorld(i);
        }

        /// <summary>Recompute world and skin matrices for bone `index` and its descendants (or all bones if index is 0 or less).</summary>
        public void UpdateWorldFrom(int index)
        {
            if (index <= 0)
            {
                UpdateWorldTransforms();
                return;
            }
            if (index >= Bones.Length) return;
            int[] sub = subtree[index];
            for (int k = 0; k < sub.Length; k++) UpdateBoneWorld(sub[k]);
        }

        /// <summary>
        /// Linear-blend skinning into `output` (flat xy, single precision like the TS Float32Array).
        /// With `offsets`, each vertex is skinned from (vertex + offset) so deformation rides the bones.
        /// </summary>
        public void SkinMesh(RuntimeMesh mesh, float[] output, float[] offsets)
        {
            double[] verts = mesh.Vertices;
            int[] start = mesh.WeightStart;
            int[] bones = mesh.WeightBones;
            double[] values = mesh.WeightValues;
            double[][] skin = Skin;
            int count = verts.Length >> 1;
            for (int v = 0; v < count; v++)
            {
                int v2 = v << 1;
                double x = verts[v2];
                double y = verts[v2 + 1];
                if (offsets != null)
                {
                    x += offsets[v2];
                    y += offsets[v2 + 1];
                }
                double ox = 0;
                double oy = 0;
                int end = start[v + 1];
                for (int k = start[v]; k < end; k++)
                {
                    double[] m = skin[bones[k]];
                    double wt = values[k];
                    ox += wt * (m[0] * x + m[2] * y + m[4]);
                    oy += wt * (m[1] * x + m[3] * y + m[5]);
                }
                output[v2] = (float)ox;
                output[v2 + 1] = (float)oy;
            }
        }
    }
}

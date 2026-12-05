using System;
using System.Collections.Generic;

namespace Lithe.Core
{
    /// <summary>
    /// Physics constraints: a damped spring particle chases each bone's animated tip; the lag
    /// drives rotation and the optional translate / scale / volume soft-body channels, with
    /// constant and gusting wind. Deterministic. Port of src/core/physics.ts.
    /// </summary>
    public sealed class PhysicsSolver
    {
        /// <summary>Largest simulation sub-step in seconds.</summary>
        public const double Step = 1.0 / 60.0;
        /// <summary>Update(dt) clamps dt to this.</summary>
        public const double MaxDt = 0.1;

        private const double Tau = 2 * Math.PI;
        private const double Eps = 1e-9;
        private const double MaxDefaultPreroll = 30;
        private const double MaxPreroll = 3600;

        private readonly Skeleton skeleton;
        private readonly int count;
        // Per-constraint state, sorted by ascending bone index.
        private readonly int[] bone;
        private readonly int[] parent;
        private readonly double[] strength, damping, mix, gravity, wind, windGust, windFreq, windPhase;
        private readonly double[] limit, rotateAmt, translateAmt, scaleAmt, limitTranslate, limitScale;
        private readonly bool[] volume;
        private readonly double[] px, py, vx, vy, prevX, prevY;
        private readonly bool[] started;
        private double windTime;

        public PhysicsSolver(Skeleton skeleton, PhysicsData[] physics)
        {
            this.skeleton = skeleton;
            var seen = new HashSet<int>();
            var items = new List<KeyValuePair<int, PhysicsData>>();
            for (int i = 0; i < physics.Length; i++)
            {
                PhysicsData data = physics[i];
                int idx = skeleton.BoneIndex(data.Bone);
                if (!(skeleton.Bones[idx].Length > 0))
                {
                    throw new InvalidOperationException("Physics constraint \"" + data.Name + "\": bone \"" + data.Bone + "\" must have length > 0");
                }
                if (!seen.Add(idx))
                {
                    throw new InvalidOperationException("Physics constraint \"" + data.Name + "\": bone \"" + data.Bone + "\" already has a constraint");
                }
                items.Add(new KeyValuePair<int, PhysicsData>(idx, data));
            }
            // Bone indices are unique, so this ordering is total and needs no stable sort.
            items.Sort(delegate (KeyValuePair<int, PhysicsData> a, KeyValuePair<int, PhysicsData> b) { return a.Key.CompareTo(b.Key); });
            int n = items.Count;
            count = n;
            bone = new int[n];
            parent = new int[n];
            strength = new double[n];
            damping = new double[n];
            mix = new double[n];
            gravity = new double[n];
            wind = new double[n];
            windGust = new double[n];
            windFreq = new double[n];
            windPhase = new double[n];
            limit = new double[n];
            rotateAmt = new double[n];
            translateAmt = new double[n];
            scaleAmt = new double[n];
            volume = new bool[n];
            limitTranslate = new double[n];
            limitScale = new double[n];
            px = new double[n];
            py = new double[n];
            vx = new double[n];
            vy = new double[n];
            prevX = new double[n];
            prevY = new double[n];
            started = new bool[n];
            for (int k = 0; k < n; k++)
            {
                int idx = items[k].Key;
                PhysicsData data = items[k].Value;
                bone[k] = idx;
                parent[k] = skeleton.ParentIndex[idx];
                strength[k] = data.Strength;
                damping[k] = data.Damping;
                mix[k] = data.Mix;
                gravity[k] = data.Gravity;
                wind[k] = data.Wind;
                windGust[k] = data.WindGust;
                windFreq[k] = data.WindFreq;
                windPhase[k] = data.WindPhase % 1;
                limit[k] = data.Limit;
                rotateAmt[k] = data.Rotate;
                translateAmt[k] = data.Translate;
                scaleAmt[k] = data.Scale;
                volume[k] = data.Volume;
                limitTranslate[k] = data.LimitTranslate;
                limitScale[k] = data.LimitScale;
            }
        }

        /// <summary>Forget all simulation state. The next Update() snaps each particle to its target with zero velocity.</summary>
        public void Reset()
        {
            windTime = 0;
            for (int k = 0; k < count; k++)
            {
                started[k] = false;
                vx[k] = 0;
                vy[k] = 0;
            }
        }

        /// <summary>
        /// Advance the simulation by dt seconds and apply it to the skeleton, which must just have
        /// been posed for the new moment WITHOUT physics. `time` is the animation clock at the end
        /// of this step (null: the wind clock advances by the simulated step). `loopDuration` is 0
        /// for a one-shot.
        /// </summary>
        public void Update(double dt, double? time, double loopDuration)
        {
            Skeleton sk = skeleton;
            double step = dt;
            if (!(step > 0)) step = 0;
            else if (step > MaxDt) step = MaxDt;
            int legacySteps = Math.Max(1, (int)Math.Ceiling(step / Step));
            // Subtraction at a wrapped endpoint can round a nominal 1/60 s step slightly upward.
            int breezeSteps = Math.Max(1, (int)Math.Ceiling((step - Eps) / Step));
            windTime = time ?? windTime + step;

            for (int k = 0; k < count; k++)
            {
                int b = bone[k];
                sk.UpdateWorldFrom(b);
                double[] w = sk.World[b];
                double len = sk.Bones[b].Length;
                double ox = w[4];
                double oy = w[5];
                double tx = w[0] * len + ox;
                double ty = w[1] * len + oy;

                if (!started[k])
                {
                    started[k] = true;
                    px[k] = tx;
                    py[k] = ty;
                    vx[k] = 0;
                    vy[k] = 0;
                    prevX[k] = tx;
                    prevY[k] = ty;
                }

                if (step > 0)
                {
                    double str = strength[k];
                    double damp = damping[k];
                    double wnd = wind[k];
                    double gust = windGust[k];
                    double freq = windFreq[k];
                    bool breezy = gust > 0 && freq > 0;
                    int n = breezy ? breezeSteps : legacySteps;
                    double h = step / n;
                    // A loop uses at least one whole cycle, so the forcing is continuous across the wrap.
                    double cycles = breezy && loopDuration > 0 ? Math.Max(1, Math.Floor(freq * loopDuration + 0.5)) : 0;
                    double grav = gravity[k];
                    double ax0 = prevX[k];
                    double ay0 = prevY[k];
                    double ppx = px[k];
                    double ppy = py[k];
                    double pvx = vx[k];
                    double pvy = vy[k];
                    for (int s = 1; s <= n; s++)
                    {
                        double f = (double)s / n;
                        double targetX = ax0 + (tx - ax0) * f;
                        double targetY = ay0 + (ty - ay0) * f;
                        double accX = str * (targetX - ppx) - damp * pvx + wnd;
                        if (breezy)
                        {
                            double t = windTime - (n - s) * h;
                            double phase = cycles > 0 ? ((t % loopDuration) / loopDuration) * cycles : t * freq;
                            accX += gust * Math.Sin(Tau * ((phase % 1) + windPhase[k]));
                        }
                        double accY = str * (targetY - ppy) - damp * pvy + grav;
                        pvx += accX * h;
                        pvy += accY * h;
                        ppx += pvx * h;
                        ppy += pvy * h;
                    }
                    px[k] = ppx;
                    py[k] = ppy;
                    vx[k] = pvx;
                    vy[k] = pvy;
                }

                double ux = tx - ox;
                double uy = ty - oy;
                double uLen = Mat2D.Hypot(ux, uy);
                double lagX = px[k] - tx;
                double lagY = py[k] - ty;
                double m = mix[k];
                int pi = parent[k];
                double[] pw = pi >= 0 ? sk.World[pi] : null;
                BonePose pose = sk.Pose[b];

                // 1. Positional lag (origin lags its animated world position).
                double tAmt = translateAmt[k];
                if (tAmt > 0 && m > 0)
                {
                    double dx = lagX;
                    double dy = lagY;
                    double limT = limitTranslate[k];
                    if (limT > 0)
                    {
                        double mag = Mat2D.Hypot(dx, dy);
                        if (mag > limT)
                        {
                            double s = limT / mag;
                            dx *= s;
                            dy *= s;
                        }
                    }
                    dx *= tAmt * m;
                    dy *= tAmt * m;
                    if (pw != null)
                    {
                        double det = pw[0] * pw[3] - pw[1] * pw[2];
                        if (Math.Abs(det) > Eps)
                        {
                            pose.X += (pw[3] * dx - pw[2] * dy) / det;
                            pose.Y += (-pw[1] * dx + pw[0] * dy) / det;
                        }
                    }
                    else
                    {
                        pose.X += dx;
                        pose.Y += dy;
                    }
                }

                // 2. Angular swing.
                double rAmt = rotateAmt[k];
                if (rAmt > 0)
                {
                    double qx = px[k] - ox;
                    double qy = py[k] - oy;
                    double delta = 0;
                    if (Mat2D.Hypot(qx, qy) > Eps && uLen > Eps)
                    {
                        delta = Math.Atan2(ux * qy - uy * qx, ux * qx + uy * qy) * Mat2D.RadToDeg;
                        double lim = limit[k];
                        if (lim > 0) delta = Math.Min(lim, Math.Max(-lim, delta));
                        delta *= rAmt == 1 ? m : rAmt * m;
                    }
                    if (pw != null && pw[0] * pw[3] - pw[1] * pw[2] < 0) delta = -delta;
                    pose.Rotation += delta;
                }

                // 3. Axial squash and stretch (optional volume preservation on the cross axis).
                double sAmt = scaleAmt[k];
                if (sAmt > 0 && m > 0 && uLen > Eps)
                {
                    double along = (lagX * ux + lagY * uy) / (uLen * uLen);
                    double limS = limitScale[k];
                    if (limS > 0) along = Math.Min(limS, Math.Max(-limS, along));
                    double factor = Math.Max(0.1, 1 + along * sAmt * m);
                    pose.ScaleX *= factor;
                    if (volume[k]) pose.ScaleY /= factor;
                }

                sk.UpdateWorldFrom(b);
                prevX[k] = tx;
                prevY[k] = ty;
            }
        }

        /// <summary>
        /// Pose the skeleton at `time`, reproducibly, including physics: the springs are simulated
        /// from a pre-roll (two durations for a loop, at most 30 s; from time 0 for a one-shot) in
        /// fixed 1/60 s steps. `afterAnimation` runs after every animation step and before physics
        /// (IK and the other constraints) and must leave world transforms current.
        /// </summary>
        public static void PoseAt(Skeleton skeleton, AnimationData anim, PhysicsSolver solver, double time, Action<double, AnimationData> afterAnimation)
        {
            if (anim == null)
            {
                skeleton.SetToSetupPose();
                skeleton.UpdateWorldTransforms();
                if (afterAnimation != null) afterAnimation(time, anim);
                if (solver != null)
                {
                    solver.Reset();
                    solver.Update(0, null, 0);
                }
                return;
            }
            if (solver == null)
            {
                AnimationSampler.ApplyAnimation(skeleton, anim, time);
                if (afterAnimation != null) afterAnimation(time, anim);
                return;
            }
            double preroll = anim.Loop && anim.Duration > 0 ? Math.Min(2 * anim.Duration, MaxDefaultPreroll) : time;
            if (!(preroll > 0)) preroll = 0;
            if (preroll > MaxPreroll) preroll = MaxPreroll;

            solver.Reset();
            double loopDuration = anim.Loop ? anim.Duration : 0;
            double t0 = time - preroll;
            AnimationSampler.ApplyAnimation(skeleton, anim, t0);
            if (afterAnimation != null) afterAnimation(t0, anim);
            solver.Update(0, t0, loopDuration);
            double prevT = t0;
            for (int k = 1; prevT < time; k++)
            {
                double t = t0 + k * Step;
                double step = Step;
                if (t >= time - Eps)
                {
                    t = time;
                    step = Math.Max(0, time - prevT);
                }
                AnimationSampler.ApplyAnimation(skeleton, anim, t);
                if (afterAnimation != null) afterAnimation(t, anim);
                solver.Update(step, t, loopDuration);
                prevT = t;
            }
        }
    }
}

using System;
using System.Collections.Generic;

namespace Lithe.Core
{
    public sealed class PlayerOptions
    {
        /// <summary>Animation to start with. Null: the first base animation (else the first animation).</summary>
        public string Animation;
        /// <summary>Start in the setup pose with no animation (not available in the web player, which always starts a clip).</summary>
        public bool NoAnimation;
        /// <summary>Skin to start with. Null: the character's own layers.</summary>
        public string Skin;
        public bool Autoplay = true;
        public double Speed = 1;
        public bool Physics = true;
    }

    public sealed class PlayOptions
    {
        /// <summary>Override the animation's own loop flag.</summary>
        public bool? Loop;
        /// <summary>Start time in seconds.</summary>
        public double From;
        /// <summary>Crossfade from the previous base clip over this many playback seconds.</summary>
        public double Fade;
    }

    /// <summary>A layer prepared for the current skin, with this frame's skinned geometry and tint.</summary>
    public sealed class ActiveLayer
    {
        public string Name;
        public RuntimeMesh Mesh;
        /// <summary>This frame's skinned vertex positions in rig space, flat xy. Valid for layers in the draw list.</summary>
        public float[] Positions;
        internal float[] Offsets;
        internal bool Deformable;
        /// <summary>Index into RuntimeData.Clips / LithePlayer.ClipPolygons, or -1 when unclipped.</summary>
        public int ClipIndex = -1;
        /// <summary>Visibility without animation: the skin's override, else the layer's own, else true.</summary>
        public bool BaseVisible;
        public double[] Color;
        public BlendMode Blend;
        /// <summary>This frame's tint [r, g, b, a] (straight, not premultiplied).</summary>
        public readonly double[] Tint = { 1, 1, 1, 1 };
        /// <summary>Position in LithePlayer.Layers.</summary>
        public int Index;
        internal double SortKey;
    }

    /// <summary>Base clips, masked expression overlays and continuous parameters of a character.</summary>
    public sealed class AnimationGroups
    {
        public readonly List<string> Base = new List<string>();
        public readonly List<string> Expressions = new List<string>();
        public ExpressionParameter[] Parameters;
    }

    /// <summary>
    /// Plays an exported character without drawing it: an engine-free port of the web runtime's
    /// L2DPlayer (src/runtime/player.ts). Each Update() poses the skeleton and leaves the frame in
    /// DrawList (layers back to front with skinned rig-space positions and tints) and ClipPolygons.
    /// Everything stays in rig space (pixels, +y down); an engine layer converts on upload.
    /// </summary>
    public sealed class LithePlayer
    {
        private static readonly object AutoBlinkSlot = new object();

        public readonly RuntimeData Data;
        public readonly Skeleton Skeleton;
        /// <summary>Playback rate multiplier.</summary>
        public double Speed;
        /// <summary>Whether physics constraints run.</summary>
        public bool Physics;
        /// <summary>Called when a non-looping animation reaches its end.</summary>
        public Action<string> OnComplete;
        /// <summary>Called for each animation event passed during playback (never on seek).</summary>
        public Action<FiredEvent> OnEvent;
        /// <summary>Called when Tap() starts a box's reaction: (box, animation).</summary>
        public Action<string, string> OnTap;
        /// <summary>Source of 0..1 random numbers for picking a tap reaction.</summary>
        public Func<double> RandomSource;

        /// <summary>The layers prepared for the current skin, in rig order.</summary>
        public readonly List<ActiveLayer> Layers = new List<ActiveLayer>();
        /// <summary>This frame's visible layers, back to front.</summary>
        public readonly List<ActiveLayer> DrawList = new List<ActiveLayer>();
        /// <summary>This frame's clip polygons in rig space (flat xy), one per RuntimeData.Clips entry.</summary>
        public readonly float[][] ClipPolygons;
        /// <summary>Incremented whenever Layers is rebuilt (skin change), so a renderer can rebuild its buffers.</summary>
        public int LayersRevision { get; private set; }

        private readonly Poser poser;
        private readonly LayerState layerState = new LayerState();
        private readonly List<FiredEvent> firedEvents = new List<FiredEvent>();
        private readonly List<ActiveLayer> shownLayers = new List<ActiveLayer>();
        private readonly ExpressionPlayback expressionPlayback = new ExpressionPlayback();
        private readonly Dictionary<string, double> parameterValues = new Dictionary<string, double>(StringComparer.Ordinal);
        private readonly Dictionary<string, int> scratchRank = new Dictionary<string, int>(StringComparer.Ordinal);
        private readonly AnimationLayer scratchOutgoing = new AnimationLayer();
        private readonly PoseOptions scratchPoseOptions = new PoseOptions();
        private readonly System.Random defaultRandom = new System.Random();
        private AnimationGroups groups;

        private sealed class Transition
        {
            public AnimationData Animation;
            public double Time;
            public double Elapsed;
            public double Duration;
            public BonePose[] Snapshot;
        }

        private sealed class TapReturn
        {
            public string After;
            public string To;
            public double Fade;
        }

        private AnimationData anim;
        /// <summary>`anim`, or a copy with the loop flag overridden by Play.</summary>
        private AnimationData posed;
        private TapReturn tapReturn;
        private Transition transition;
        private BonePose[] snapshotA;
        private BonePose[] snapshotB;
        private ExpressionStack captureStack;
        private bool blinkEnabled;
        private string skinName;
        private bool? loopOverride;
        private double timeSec;
        private bool isPlaying;
        private bool completed;
        /// <summary>True after any jump in time, so physics is re-simulated up to the new moment.</summary>
        private bool jumped = true;

        public LithePlayer(RuntimeData data, PlayerOptions options)
        {
            if (data == null) throw new ArgumentNullException("data");
            if (options == null) options = new PlayerOptions();
            Data = data;
            Speed = options.Speed;
            Physics = options.Physics;
            Skeleton = new Skeleton(data.Bones);
            poser = new Poser(Skeleton, data);
            ClipPolygons = new float[data.Clips.Length][];
            for (int i = 0; i < data.Clips.Length; i++) ClipPolygons[i] = new float[data.Clips[i].Points.Length * 2];
            SetSkin(options.Skin);
            if (!options.NoAnimation)
            {
                string first = options.Animation;
                if (first == null)
                {
                    List<string> baseNames = BaseAnimations;
                    first = baseNames.Count > 0 ? baseNames[0] : data.Animations.Length > 0 ? data.Animations[0].Name : null;
                }
                if (first != null) Play(first, null);
            }
            if (!options.Autoplay) isPlaying = false;
        }

        /// <summary>Partition a character's animations into base clips, masked expressions and parameters.</summary>
        public static AnimationGroups ClassifyAnimations(RuntimeData data)
        {
            var result = new AnimationGroups { Parameters = data.Parameters };
            var paramAnims = new HashSet<string>(StringComparer.Ordinal);
            for (int i = 0; i < data.Parameters.Length; i++) paramAnims.Add(data.Parameters[i].Animation);
            for (int i = 0; i < data.Animations.Length; i++)
            {
                AnimationData a = data.Animations[i];
                if (paramAnims.Contains(a.Name)) continue;
                if (a.Mask != null) result.Expressions.Add(a.Name);
                else result.Base.Add(a.Name);
            }
            return result;
        }

        private AnimationGroups Groups { get { return groups ?? (groups = ClassifyAnimations(Data)); } }

        public List<string> Animations
        {
            get
            {
                var names = new List<string>(Data.Animations.Length);
                for (int i = 0; i < Data.Animations.Length; i++) names.Add(Data.Animations[i].Name);
                return names;
            }
        }

        /// <summary>Base animations: clips that are neither masked nor driven by a parameter.</summary>
        public List<string> BaseAnimations { get { return Groups.Base; } }
        /// <summary>Masked overlay animations (expressions), excluding parameter-driven clips.</summary>
        public List<string> Expressions { get { return Groups.Expressions; } }
        public ExpressionParameter[] Parameters { get { return Data.Parameters; } }

        public List<string> Skins
        {
            get
            {
                var names = new List<string>(Data.Skins.Length);
                for (int i = 0; i < Data.Skins.Length; i++) names.Add(Data.Skins[i].Name);
                return names;
            }
        }

        /// <summary>Name of the current base animation, or null.</summary>
        public string Animation { get { return anim != null ? anim.Name : null; } }
        public string Skin { get { return skinName; } }
        public bool Playing { get { return isPlaying; } }
        /// <summary>Current time within the animation, in seconds.</summary>
        public double Time { get { return timeSec; } }
        public double Duration { get { return anim != null ? anim.Duration : 0; } }

        /// <summary>Position and facing in rig space of a named attachment point for the current pose, or null.</summary>
        public WorldPoint? GetPoint(string name)
        {
            for (int i = 0; i < Data.Points.Length; i++)
            {
                if (Data.Points[i].Name == name) return Attach.PointWorld(Skeleton, Data.Points[i]);
            }
            return null;
        }

        /// <summary>Names of the posed bounding boxes under a rig-space point.</summary>
        public List<string> HitTest(double rigX, double rigY)
        {
            return Attach.HitTest(Skeleton, Data.BoundingBoxes, rigX, rigY);
        }

        /// <summary>
        /// Tap at a rig-space point: the first box under it with a tap reaction plays one of its
        /// animations once (crossfaded), then the player returns to the box's `next` animation, or
        /// to the one that was playing before. Returns the reaction, or null when nothing reacts.
        /// </summary>
        public TapChoice Tap(double rigX, double rigY)
        {
            double random = RandomSource != null ? RandomSource() : defaultRandom.NextDouble();
            TapChoice choice = Attach.ChooseTapReaction(Data.BoundingBoxes, HitTest(rigX, rigY), anim != null ? anim.Name : null,
                tapReturn != null ? tapReturn.To : null, random);
            if (choice == null) return null;
            Play(choice.Animation, new PlayOptions { Loop = false, Fade = choice.Fade });
            if (choice.ReturnTo != null) tapReturn = new TapReturn { After = choice.Animation, To = choice.ReturnTo, Fade = choice.Fade };
            if (OnTap != null) OnTap(choice.Box, choice.Animation);
            return choice;
        }

        /// <summary>Start an animation by name. Throws if there is no such animation.</summary>
        public void Play(string name, PlayOptions options)
        {
            AnimationData next = Data.FindAnimation(name);
            if (next == null) throw new ArgumentException("Lithe: no animation \"" + name + "\". Available: " + string.Join(", ", Animations.ToArray()));
            if (options == null) options = new PlayOptions();
            double fade = ExpressionPlayback.CheckedFade(options.Fade);
            tapReturn = null;
            double from = options.From;
            if (double.IsNaN(from) || double.IsInfinity(from)) throw new ArgumentOutOfRangeException("options", "Lithe: start time must be finite");
            if (fade > 0 && posed != null)
            {
                BonePose[] snapshot = null;
                if (transition != null)
                {
                    double prevWeight = ExpressionPlayback.FadeWeight(1, 0, transition.Elapsed, transition.Duration);
                    if (prevWeight > 0) snapshot = CaptureBasePose(posed, timeSec, transition, prevWeight);
                }
                transition = new Transition { Animation = posed, Time = timeSec, Elapsed = 0, Duration = fade, Snapshot = snapshot };
            }
            else
            {
                transition = null;
            }
            anim = next;
            loopOverride = options.Loop;
            posed = options.Loop.HasValue && options.Loop.Value != next.Loop ? next.WithLoop(options.Loop.Value) : next;
            timeSec = from;
            isPlaying = true;
            completed = false;
            jumped = transition == null || jumped;
            RefreshDeformable();
        }

        /// <summary>Drop the base animation and hold the setup pose (overlays and parameters still apply).</summary>
        public void Stop()
        {
            anim = null;
            posed = null;
            transition = null;
            tapReturn = null;
            loopOverride = null;
            timeSec = 0;
            isPlaying = false;
            completed = false;
            jumped = true;
            RefreshDeformable();
        }

        private BonePose[] MakeBuffer()
        {
            BoneData[] bones = Skeleton.Bones;
            var buffer = new BonePose[bones.Length];
            for (int i = 0; i < bones.Length; i++)
            {
                BoneData b = bones[i];
                buffer[i] = new BonePose { X = b.X, Y = b.Y, Rotation = b.Rotation, ScaleX = b.ScaleX, ScaleY = b.ScaleY, ShearX = b.ShearX, ShearY = b.ShearY };
            }
            return buffer;
        }

        /// <summary>The blended base pose of an interrupted crossfade, so the next fade starts from what was on screen.</summary>
        private BonePose[] CaptureBasePose(AnimationData baseAnim, double time, Transition prev, double prevWeight)
        {
            BonePose[] output = prev.Snapshot != null && ReferenceEquals(prev.Snapshot, snapshotA)
                ? (snapshotB ?? (snapshotB = MakeBuffer()))
                : (snapshotA ?? (snapshotA = MakeBuffer()));
            ExpressionStack stack = captureStack ?? (captureStack = new ExpressionStack(Data));
            scratchOutgoing.Animation = prev.Animation;
            scratchOutgoing.Time = null;
            scratchOutgoing.ClockOffset = prev.Time - time;
            scratchOutgoing.Weight = prevWeight;
            stack.Configure(baseAnim, new ExpressionOptions { Outgoing = scratchOutgoing, OutgoingPose = prev.Snapshot, IncludeParameters = false });
            stack.SampleBonePose(Skeleton, time, output);
            return output;
        }

        /// <summary>Start or adjust a named overlay slot. Reweighting the same clip keeps its clock.</summary>
        public void SetLayer(object slot, string name, SetLayerOptions options)
        {
            if (slot == null) throw new ArgumentNullException("slot");
            AnimationData animation = Data.FindAnimation(name);
            if (animation == null) throw new ArgumentException("Lithe: no animation \"" + name + "\"");
            expressionPlayback.Set(slot, animation, options);
        }

        /// <summary>Remove an overlay slot, or fade it out over `fade` seconds.</summary>
        public void ClearLayer(object slot, double fade)
        {
            if (slot == null) throw new ArgumentNullException("slot");
            expressionPlayback.Clear(slot, fade);
        }

        /// <summary>The clip currently shown in a slot (not one fading out), or null.</summary>
        public string LayerAnimation(object slot)
        {
            return slot == null ? null : expressionPlayback.ActiveAnimation(slot);
        }

        private ExpressionParameter FindParameter(string name)
        {
            for (int i = 0; i < Data.Parameters.Length; i++)
            {
                if (Data.Parameters[i].Name == name) return Data.Parameters[i];
            }
            return null;
        }

        /// <summary>Set a continuous parameter. Values outside the declared range are clamped. Returns the stored value.</summary>
        public double SetParam(string name, double value)
        {
            ExpressionParameter parameter = FindParameter(name);
            if (parameter == null) throw new ArgumentException("Lithe: no parameter \"" + name + "\"");
            if (double.IsNaN(value) || double.IsInfinity(value)) throw new ArgumentOutOfRangeException("value", "Lithe: parameter value must be finite");
            double clamped = Math.Min(parameter.Max, Math.Max(parameter.Min, value));
            parameterValues[name] = clamped;
            return clamped;
        }

        /// <summary>The value last set for a parameter, or its declared default.</summary>
        public double GetParam(string name)
        {
            double value;
            if (parameterValues.TryGetValue(name, out value)) return value;
            ExpressionParameter parameter = FindParameter(name);
            if (parameter == null) throw new ArgumentException("Lithe: no parameter \"" + name + "\"");
            return parameter.Default;
        }

        /// <summary>Loop the "blink" animation as a private overlay.</summary>
        public bool AutoBlink
        {
            get { return blinkEnabled; }
            set
            {
                if (!value) expressionPlayback.Clear(AutoBlinkSlot, 0);
                else
                {
                    AnimationData blink = Data.FindAnimation("blink");
                    if (blink == null) throw new InvalidOperationException("Lithe: autoBlink needs a \"blink\" animation");
                    expressionPlayback.Set(AutoBlinkSlot, blink, new SetLayerOptions { Loop = true });
                }
                blinkEnabled = value;
            }
        }

        public void Pause()
        {
            isPlaying = false;
        }

        public void Resume()
        {
            if (anim != null) isPlaying = true;
        }

        /// <summary>Jump to a time in the current animation (stays paused or playing as it was).</summary>
        public void Seek(double seconds)
        {
            if (double.IsNaN(seconds) || double.IsInfinity(seconds)) throw new ArgumentOutOfRangeException("seconds", "Lithe: seek time must be finite");
            timeSec = seconds;
            transition = null;
            expressionPlayback.Seek(seconds);
            completed = false;
            jumped = true;
        }

        /// <summary>Switch skin by name, or null for the character's own layers. Throws if there is no such skin.</summary>
        public void SetSkin(string name)
        {
            RuntimeSkin skin = null;
            if (name != null)
            {
                for (int i = 0; i < Data.Skins.Length; i++)
                {
                    if (Data.Skins[i].Name == name)
                    {
                        skin = Data.Skins[i];
                        break;
                    }
                }
                if (skin == null) throw new ArgumentException("Lithe: no skin \"" + name + "\". Available: " + string.Join(", ", Skins.ToArray()));
            }
            Layers.Clear();
            DrawList.Clear();
            // Layers hidden by default are still prepared when some animation can switch them on.
            var activated = new HashSet<string>(StringComparer.Ordinal);
            for (int a = 0; a < Data.Animations.Length; a++)
            {
                LayerTrack[] tracks = Data.Animations[a].LayerTracks;
                if (tracks == null) continue;
                for (int t = 0; t < tracks.Length; t++)
                {
                    VisibleKey[] keys = tracks[t].Visible;
                    if (keys == null) continue;
                    for (int k = 0; k < keys.Length; k++)
                    {
                        if (keys[k].V)
                        {
                            activated.Add(tracks[t].Layer);
                            break;
                        }
                    }
                }
            }
            for (int i = 0; i < Data.Layers.Length; i++)
            {
                RuntimeLayer layer = Data.Layers[i];
                RuntimeSkinLayer over = null;
                if (skin != null) skin.Layers.TryGetValue(layer.Name, out over);
                bool baseVisible = (over != null ? over.Visible : null) ?? layer.Visible ?? true;
                if (!baseVisible && !activated.Contains(layer.Name)) continue;
                RuntimeMesh mesh = (over != null ? over.Mesh : null) ?? layer.Mesh;
                Layers.Add(new ActiveLayer
                {
                    Name = layer.Name,
                    Mesh = mesh,
                    Positions = new float[mesh.Vertices.Length],
                    Offsets = new float[mesh.Vertices.Length],
                    ClipIndex = ClipSampler.ClipForLayer(Data.Clips, layer.Name),
                    BaseVisible = baseVisible,
                    Color = layer.Color,
                    Blend = layer.Blend,
                    Index = Layers.Count,
                });
            }
            skinName = name;
            LayersRevision++;
            RefreshDeformable();
        }

        private void RefreshDeformable()
        {
            for (int i = 0; i < Layers.Count; i++)
            {
                ActiveLayer l = Layers[i];
                DeformTrack track = anim != null ? anim.FindDeformTrack(l.Name) : null;
                // A skin may give a layer a different mesh; a deform track only fits its own.
                bool fits = track != null;
                if (track != null)
                {
                    for (int k = 0; k < track.Keys.Length; k++)
                    {
                        if (track.Keys[k].Offsets.Length != l.Mesh.Vertices.Length)
                        {
                            fits = false;
                            break;
                        }
                    }
                }
                l.Deformable = fits;
            }
        }

        /// <summary>
        /// Advance by `deltaSeconds` of real time (clamped to 0.1 s, scaled by Speed; nothing
        /// advances while paused) and pose the frame. Call once per rendered frame.
        /// </summary>
        public void Update(double deltaSeconds)
        {
            double dt = Math.Min(0.1, deltaSeconds) * Speed;
            Step(isPlaying ? dt : 0);
        }

        /// <summary>Pose the current moment again without advancing time.</summary>
        public void Evaluate()
        {
            Step(0);
        }

        /// <summary>Advance by exactly `dt` playback seconds (no clamp, no Speed) and pose the frame.</summary>
        public void Step(double dt)
        {
            AnimationData current = anim;
            double stepDt = isPlaying && dt > 0 ? dt : 0;
            bool finished = false;
            firedEvents.Clear();
            if (current != null && stepDt > 0)
            {
                double prevTime = timeSec;
                double rawTo = prevTime + stepDt;
                timeSec = rawTo;
                bool loop = loopOverride ?? current.Loop;
                EventCollector.Collect(current, prevTime, rawTo, loop, Data.Events, firedEvents);
                if (loop)
                {
                    if (current.Duration > 0 && timeSec >= current.Duration) timeSec %= current.Duration;
                }
                else if (timeSec >= current.Duration)
                {
                    timeSec = current.Duration;
                    finished = !completed;
                    completed = true;
                }
            }

            AnimationData posedAnim = posed;
            expressionPlayback.Advance(stepDt, Data.Events, firedEvents, AutoBlinkSlot);
            Transition outgoing = transition;
            if (outgoing != null && stepDt > 0)
            {
                double step = Math.Min(stepDt, outgoing.Duration - outgoing.Elapsed);
                EventCollector.Collect(outgoing.Animation, outgoing.Time, outgoing.Time + step, outgoing.Animation.Loop, Data.Events, firedEvents);
                outgoing.Time += step;
                outgoing.Elapsed += step;
                if (outgoing.Elapsed >= outgoing.Duration) transition = null;
            }
            PoseOptions poseOptions = scratchPoseOptions;
            poseOptions.Physics = Physics;
            poseOptions.Layers = expressionPlayback.PoseLayers(timeSec);
            poseOptions.Params = parameterValues.Count > 0 ? parameterValues : null;
            if (transition != null)
            {
                scratchOutgoing.Animation = transition.Animation;
                scratchOutgoing.Time = null;
                scratchOutgoing.ClockOffset = transition.Time - timeSec;
                scratchOutgoing.Weight = ExpressionPlayback.FadeWeight(1, 0, transition.Elapsed, transition.Duration);
                poseOptions.Outgoing = scratchOutgoing;
                poseOptions.OutgoingPose = transition.Snapshot;
            }
            else
            {
                poseOptions.Outgoing = null;
                poseOptions.OutgoingPose = null;
            }
            ExpressionStack expression;
            if (jumped || posedAnim == null)
            {
                expression = poser.PoseAt(posedAnim, timeSec, poseOptions);
                jumped = false;
            }
            else
            {
                expression = poser.Advance(posedAnim, timeSec, stepDt, poseOptions);
            }

            // Per-frame layer state: visibility, tint and draw order.
            List<ActiveLayer> shown = shownLayers;
            shown.Clear();
            for (int i = 0; i < Layers.Count; i++)
            {
                ActiveLayer l = Layers[i];
                if (expression != null) expression.LayerState(l.Name, timeSec, l.BaseVisible, l.Color, layerState);
                else LayerStateSampler.Sample(posedAnim, l.Name, timeSec, l.BaseVisible, l.Color, layerState);
                double[] c = layerState.Color;
                if (!layerState.Visible || !(c[3] > 0)) continue;
                l.Tint[0] = c[0];
                l.Tint[1] = c[1];
                l.Tint[2] = c[2];
                l.Tint[3] = c[3];
                shown.Add(l);
            }
            string[] names = expression != null ? expression.DrawOrder(timeSec) : LayerStateSampler.SampleDrawOrder(posedAnim, timeSec);
            DrawList.Clear();
            DrawList.AddRange(shown);
            if (names != null && shown.Count > 1)
            {
                scratchRank.Clear();
                for (int k = 0; k < names.Length; k++) scratchRank[names[k]] = k;
                for (int k = 0; k < DrawList.Count; k++)
                {
                    int rank;
                    DrawList[k].SortKey = scratchRank.TryGetValue(DrawList[k].Name, out rank) ? rank : 1e9 + k;
                }
                // Stable insertion sort (the JS sort is stable); the list is nearly sorted already.
                for (int i = 1; i < DrawList.Count; i++)
                {
                    ActiveLayer item = DrawList[i];
                    int j = i - 1;
                    while (j >= 0 && DrawList[j].SortKey > item.SortKey)
                    {
                        DrawList[j + 1] = DrawList[j];
                        j--;
                    }
                    DrawList[j + 1] = item;
                }
            }
            if (poser.HasWarps) poser.SampleWarps(posedAnim, timeSec, expression);
            for (int i = 0; i < DrawList.Count; i++)
            {
                ActiveLayer l = DrawList[i];
                bool deformed = expression != null
                    ? expression.Deform(l.Name, timeSec, l.Offsets)
                    : l.Deformable && DeformSampler.SampleLayer(posedAnim, l.Name, timeSec, l.Offsets);
                Skeleton.SkinMesh(l.Mesh, l.Positions, deformed ? l.Offsets : null);
                if (poser.HasWarps) poser.ApplyLayerWarps(l.Name, l.Positions);
            }
            for (int i = 0; i < Data.Clips.Length; i++) ClipSampler.ClipPolygon(Skeleton, Data.Clips[i], ClipPolygons[i]);

            if (OnEvent != null)
            {
                for (int i = 0; i < firedEvents.Count; i++) OnEvent(firedEvents[i]);
            }
            if (finished && current != null) Complete(current.Name);
        }

        /// <summary>A non-looping clip ended: return from a tap reaction, then tell the caller.</summary>
        private void Complete(string name)
        {
            isPlaying = false;
            TapReturn back = tapReturn;
            if (back != null && back.After == name && Data.FindAnimation(back.To) != null) Play(back.To, new PlayOptions { Fade = back.Fade });
            if (OnComplete != null) OnComplete(name);
        }
    }
}

using System;
using System.Collections.Generic;

namespace Lithe.Core
{
    public sealed class SetLayerOptions
    {
        /// <summary>0..1. Default 1.</summary>
        public double Weight = 1;
        /// <summary>Override the clip's own loop flag. Null keeps it.</summary>
        public bool? Loop;
        /// <summary>Fade in (and fade the slot's previous clip out) over this many playback seconds.</summary>
        public double Fade;
        public LayerMode Mode = LayerMode.Add;
        /// <summary>
        /// Hold the layer at this clip time instead of running it. Not in the web player's options
        /// (the CLI's `--layer name:weight:time` and the Godot runtime's `time` do the same).
        /// </summary>
        public double? HoldTime;
    }

    /// <summary>
    /// Overlay slots with fades: each slot holds the clip being shown plus any clips still fading
    /// out. Port of src/runtime/expression-playback.ts.
    /// </summary>
    public sealed class ExpressionPlayback
    {
        private sealed class Voice
        {
            public AnimationData Animation;
            public LayerMode Mode;
            public double Time;
            public double Weight;
            public double From;
            public double To;
            public double Elapsed;
            public double Duration;
            public bool Retiring;
            public double? HoldTime;
        }

        private sealed class Slot
        {
            public object Key;
            public List<Voice> Voices;
        }

        // Insertion ordered, like the TS Map: slot order is evaluation order.
        private readonly List<Slot> slots = new List<Slot>();
        private readonly List<AnimationLayer> scratchPoseLayers = new List<AnimationLayer>();
        private readonly List<AnimationLayer> poseLayerPool = new List<AnimationLayer>();

        public static double CheckedFade(double fade)
        {
            if (double.IsNaN(fade) || double.IsInfinity(fade) || fade < 0) throw new ArgumentOutOfRangeException("fade", "Lithe: fade must be finite and non-negative");
            return fade;
        }

        public static double FadeWeight(double from, double to, double elapsed, double duration)
        {
            if (elapsed >= duration) return to;
            if (elapsed <= 0) return from;
            return from + (to - from) * (elapsed / duration);
        }

        private int IndexOf(object key)
        {
            for (int i = 0; i < slots.Count; i++) if (Equals(slots[i].Key, key)) return i;
            return -1;
        }

        /// <summary>Start or adjust a slot. Reweighting the clip already in the slot keeps its clock.</summary>
        public void Set(object slot, AnimationData animation, SetLayerOptions options)
        {
            if (options == null) options = new SetLayerOptions();
            double weight = options.Weight;
            if (double.IsNaN(weight) || weight < 0 || weight > 1) throw new ArgumentOutOfRangeException("options", "Lithe: layer weight must be in 0..1");
            double duration = CheckedFade(options.Fade);
            LayerMode mode = options.Mode;
            bool loop = options.Loop ?? animation.Loop;
            int index = IndexOf(slot);
            Voice active = null;
            if (index >= 0)
            {
                List<Voice> voices = slots[index].Voices;
                for (int i = 0; i < voices.Count; i++)
                {
                    if (!voices[i].Retiring)
                    {
                        active = voices[i];
                        break;
                    }
                }
            }
            if (active != null && active.Animation.Name == animation.Name && active.Mode == mode && active.Animation.Loop == loop)
            {
                active.HoldTime = options.HoldTime;
                Fade(active, weight, duration);
                return;
            }
            if (duration > 0) Clear(slot, duration);
            double from = duration > 0 ? 0 : weight;
            var voice = new Voice
            {
                Animation = loop == animation.Loop ? animation : animation.WithLoop(loop),
                Mode = mode,
                Time = 0,
                Weight = from,
                From = from,
                To = weight,
                Duration = duration,
                Elapsed = 0,
                Retiring = false,
                HoldTime = options.HoldTime,
            };
            index = IndexOf(slot);
            if (index < 0)
            {
                slots.Add(new Slot { Key = slot, Voices = new List<Voice> { voice } });
            }
            else if (duration > 0)
            {
                slots[index].Voices.Add(voice);
            }
            else
            {
                // Replacing without a fade drops the old voices; the slot keeps its place in the order.
                slots[index].Voices = new List<Voice> { voice };
            }
        }

        /// <summary>Remove a slot, or fade it out over `fade` seconds.</summary>
        public void Clear(object slot, double fade)
        {
            double duration = CheckedFade(fade);
            int index = IndexOf(slot);
            if (duration == 0)
            {
                if (index >= 0) slots.RemoveAt(index);
                return;
            }
            if (index < 0) return;
            List<Voice> voices = slots[index].Voices;
            for (int i = 0; i < voices.Count; i++)
            {
                // A voice already fading out keeps its own fade, so it always reaches zero.
                if (voices[i].Retiring) continue;
                voices[i].Retiring = true;
                Fade(voices[i], 0, duration);
            }
        }

        private static void Fade(Voice voice, double to, double duration)
        {
            voice.From = voice.Weight;
            voice.To = to;
            voice.Duration = duration;
            voice.Elapsed = 0;
            if (duration == 0) voice.Weight = to;
        }

        /// <summary>The clip currently shown in a slot (not fading out), or null.</summary>
        public string ActiveAnimation(object slot)
        {
            int index = IndexOf(slot);
            if (index < 0) return null;
            List<Voice> voices = slots[index].Voices;
            for (int i = 0; i < voices.Count; i++) if (!voices[i].Retiring) return voices[i].Animation.Name;
            return null;
        }

        public void Seek(double time)
        {
            for (int s = 0; s < slots.Count; s++)
            {
                List<Voice> voices = slots[s].Voices;
                for (int i = 0; i < voices.Count; i++) voices[i].Time = time;
            }
        }

        /// <summary>Advance every voice's clock and fade by `dt`, collecting the events they pass.</summary>
        public void Advance(double dt, EventData[] definitions, List<FiredEvent> output, object privateSlot)
        {
            if (!(dt > 0)) return;
            for (int s = 0; s < slots.Count; s++)
            {
                Slot slot = slots[s];
                List<Voice> voices = slot.Voices;
                for (int i = 0; i < voices.Count; i++)
                {
                    Voice voice = voices[i];
                    double step = voice.Retiring ? Math.Min(dt, Math.Max(0, voice.Duration - voice.Elapsed)) : dt;
                    double next = voice.Time + step;
                    if (voice.Weight > 0 || voice.To > 0)
                    {
                        int start = output.Count;
                        EventCollector.Collect(voice.Animation, voice.Time, next, voice.Animation.Loop, definitions, output);
                        if (!ReferenceEquals(slot.Key, privateSlot))
                        {
                            for (int e = start; e < output.Count; e++) output[e].Slot = slot.Key;
                        }
                    }
                    voice.Time = next;
                    voice.Elapsed += dt;
                    voice.Weight = FadeWeight(voice.From, voice.To, voice.Elapsed, voice.Duration);
                }
                int write = 0;
                for (int i = 0; i < voices.Count; i++)
                {
                    Voice v = voices[i];
                    if (!v.Retiring || v.Weight > 0) voices[write++] = v;
                }
                if (write == 0)
                {
                    slots.RemoveAt(s);
                    s--;
                }
                else if (write != voices.Count) voices.RemoveRange(write, voices.Count - write);
            }
        }

        /// <summary>The layers to pose with at pose-clock `time`, or null when there are none. The list is reused.</summary>
        public IList<AnimationLayer> PoseLayers(double time)
        {
            if (slots.Count == 0) return null;
            List<AnimationLayer> result = scratchPoseLayers;
            result.Clear();
            int count = 0;
            for (int s = 0; s < slots.Count; s++)
            {
                List<Voice> voices = slots[s].Voices;
                for (int i = 0; i < voices.Count; i++)
                {
                    Voice voice = voices[i];
                    if (count == poseLayerPool.Count) poseLayerPool.Add(new AnimationLayer());
                    AnimationLayer entry = poseLayerPool[count++];
                    entry.Animation = voice.Animation;
                    entry.Weight = voice.Weight;
                    entry.Mode = voice.Mode;
                    entry.Time = voice.HoldTime;
                    entry.ClockOffset = voice.Time - time;
                    result.Add(entry);
                }
            }
            return count > 0 ? result : null;
        }
    }
}

using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using Lithe.Core;
using UnityEngine;
using UnityEngine.Networking;
using UnityEngine.Rendering;

namespace Lithe
{
    /// <summary>A timeline event fired by a clip, as passed to <see cref="LitheCharacter.EventFired"/>.</summary>
    public struct LitheEvent
    {
        public string Name;
        public int Int;
        public float Float;
        public string String;
        /// <summary>Audio path relative to the character's JSON, or null. The runtime does not play it.</summary>
        public string Audio;
        public float Volume;
        public float Balance;
        /// <summary>Clip time of the event key, in seconds.</summary>
        public float Time;
        public string Animation;
        /// <summary>The overlay slot the event came from, or null for the base clip and auto-blink.</summary>
        public object Slot;
    }

    /// <summary>
    /// Plays a Lithe character (`.l2d.json` export, schema v1 or v2, plus its atlas PNG pages).
    ///
    /// All posing is done by the engine-free core (<see cref="LithePlayer"/>) in rig space
    /// (pixels, +x right, +y down). This component converts to Unity space: one unit is
    /// <see cref="pixelsPerUnit"/> rig pixels, +y up, with <see cref="pivot"/> at the transform origin.
    /// </summary>
    [AddComponentMenu("Lithe/Lithe Character")]
    [DisallowMultipleComponent]
    [RequireComponent(typeof(MeshFilter), typeof(MeshRenderer))]
    public sealed class LitheCharacter : MonoBehaviour
    {
        /// <summary>The Godot runtime has the same limit on clip polygon points.</summary>
        public const int MaxClipPoints = 64;

        [Header("Source (one of)")]
        [Tooltip("Path of <name>.l2d.json relative to StreamingAssets. The atlas PNGs are read from the same folder.")]
        public string streamingAssetsPath = "";
        [Tooltip("The .l2d.json imported as a TextAsset. Needs Atlas Pages.")]
        public TextAsset json;
        [Tooltip("One texture per atlas page, in the order of atlas.pages in the JSON. Import them as sRGB, straight alpha, clamped.")]
        public Texture2D[] atlasPages = new Texture2D[0];

        [Header("Playback")]
        [Tooltip("Clip to start with. Empty picks \"idle\" if there is one, else the first base clip.")]
        public string animationName = "";
        [Tooltip("Skin to start with. Empty is the default look.")]
        public string skinName = "";
        public bool playOnStart = true;
        [Min(0f)] public float speed = 1f;
        public bool physics = true;
        public bool autoBlink;
        [Tooltip("Advance with unscaled time (ignores Time.timeScale).")]
        public bool useUnscaledTime;

        [Header("Display")]
        [Min(0.0001f)] public float pixelsPerUnit = 100f;
        [Tooltip("Point of the rig canvas placed at the transform origin: (0,0) bottom-left, (0.5,0) bottom centre, (1,1) top-right.")]
        public Vector2 pivot = new Vector2(0.5f, 0f);
        [Tooltip("Generate mipmaps (trilinear) for pages loaded from StreamingAssets or files. Off matches Lithe's own renderer; on is smoother when the character is drawn much smaller than its atlas, at a third more texture memory.")]
        public bool mipmaps;

        /// <summary>A non-looping base clip reached its end.</summary>
        public event Action<string> AnimationFinished;
        /// <summary>A timeline event fired.</summary>
        public event Action<LitheEvent> EventFired;
        /// <summary>A tap started a reaction: (bounding box, animation).</summary>
        public event Action<string, string> Tapped;
        /// <summary>An overlay slot changed: (slot, animation name or null when cleared).</summary>
        public event Action<object, string> LayerChanged;
        /// <summary>A parameter changed: (name, clamped value).</summary>
        public event Action<string, float> ParamChanged;
        /// <summary>Loading finished; the character is posed and drawable.</summary>
        public event Action Loaded;

        private LithePlayer player;
        private RuntimeData data;
        private Texture2D[] pages;
        private bool pagesPremultiplied;
        private bool ownsPages;
        private LitheMeshBuilder builder;
        private MeshFilter meshFilter;
        private MeshRenderer meshRenderer;
        private bool loading;

        // ---- loading ----

        /// <summary>True once a character is loaded.</summary>
        public bool IsLoaded { get { return player != null; } }
        /// <summary>The engine-free player doing the posing. Null until loaded.</summary>
        public LithePlayer Player { get { return player; } }
        /// <summary>The parsed character. Null until loaded.</summary>
        public RuntimeData Data { get { return data; } }

        private void Start()
        {
            if (player != null || loading) return;
            if (json != null) Load(json.text, atlasPages, false);
            else if (!string.IsNullOrEmpty(streamingAssetsPath)) StartCoroutine(LoadFromStreamingAssets(streamingAssetsPath));
        }

        /// <summary>
        /// Load from JSON text and page textures you already have.
        /// `premultiplied` says the textures hold premultiplied sRGB bytes uploaded without sRGB
        /// decoding (what <see cref="LitheAtlas.DecodePremultiplied"/> returns); pass false for
        /// ordinary imported textures (sRGB, straight alpha).
        /// </summary>
        public void Load(string jsonText, Texture2D[] pageTextures, bool premultiplied)
        {
            RuntimeData parsed = RuntimeLoader.Parse(jsonText);
            if (pageTextures == null || pageTextures.Length < parsed.Pages.Length)
            {
                throw new ArgumentException("Lithe: \"" + parsed.Name + "\" needs " + parsed.Pages.Length + " atlas page texture(s), got " + (pageTextures == null ? 0 : pageTextures.Length));
            }
            for (int i = 0; i < parsed.Pages.Length; i++)
            {
                if (pageTextures[i] == null) throw new ArgumentException("Lithe: atlas page " + i + " (" + parsed.Pages[i].Image + ") is missing");
            }
            Install(parsed, pageTextures, premultiplied, false);
        }

        /// <summary>Load `&lt;name&gt;.l2d.json` and its atlas PNGs from a folder on disk (editor, desktop, tools).</summary>
        public void LoadFromFile(string jsonPath)
        {
            RuntimeData parsed = RuntimeLoader.Parse(File.ReadAllText(jsonPath));
            string dir = Path.GetDirectoryName(Path.GetFullPath(jsonPath));
            var loaded = new Texture2D[parsed.Pages.Length];
            try
            {
                for (int i = 0; i < loaded.Length; i++)
                {
                    string image = parsed.Pages[i].Image;
                    loaded[i] = LitheAtlas.DecodePremultiplied(File.ReadAllBytes(Path.Combine(dir, image)), image, mipmaps);
                }
            }
            catch
            {
                for (int i = 0; i < loaded.Length; i++) LitheAtlas.DestroyObject(loaded[i]);
                throw;
            }
            Install(parsed, loaded, true, true);
        }

        /// <summary>
        /// Coroutine: load `&lt;name&gt;.l2d.json` and its atlas PNGs from StreamingAssets through
        /// UnityWebRequest, which also works where StreamingAssets is not a plain folder (Android, WebGL).
        /// </summary>
        public IEnumerator LoadFromStreamingAssets(string relativeJsonPath)
        {
            loading = true;
            string root = Application.streamingAssetsPath;
            string jsonUrl = ToUrl(root + "/" + relativeJsonPath.Replace('\\', '/'));
            string text;
            using (UnityWebRequest req = UnityWebRequest.Get(jsonUrl))
            {
                yield return req.SendWebRequest();
                if (req.result != UnityWebRequest.Result.Success)
                {
                    loading = false;
                    Debug.LogError("Lithe: could not read " + jsonUrl + ": " + req.error, this);
                    yield break;
                }
                text = req.downloadHandler.text;
            }
            RuntimeData parsed;
            try
            {
                parsed = RuntimeLoader.Parse(text);
            }
            catch (Exception e)
            {
                loading = false;
                Debug.LogError("Lithe: " + relativeJsonPath + ": " + e.Message, this);
                yield break;
            }
            string baseUrl = jsonUrl.Substring(0, jsonUrl.LastIndexOf('/') + 1);
            var loaded = new Texture2D[parsed.Pages.Length];
            for (int i = 0; i < loaded.Length; i++)
            {
                string image = parsed.Pages[i].Image;
                using (UnityWebRequest req = UnityWebRequest.Get(baseUrl + image))
                {
                    yield return req.SendWebRequest();
                    string failure = req.result != UnityWebRequest.Result.Success ? req.error : null;
                    if (failure == null)
                    {
                        try
                        {
                            loaded[i] = LitheAtlas.DecodePremultiplied(req.downloadHandler.data, image, mipmaps);
                        }
                        catch (Exception e)
                        {
                            failure = e.Message;
                        }
                    }
                    if (failure != null)
                    {
                        for (int k = 0; k < loaded.Length; k++) LitheAtlas.DestroyObject(loaded[k]);
                        loading = false;
                        Debug.LogError("Lithe: could not load atlas page " + image + ": " + failure, this);
                        yield break;
                    }
                }
            }
            loading = false;
            Install(parsed, loaded, true, true);
        }

        private static string ToUrl(string path)
        {
            return path.Contains("://") ? path : "file://" + (path.StartsWith("/") ? "" : "/") + path.Replace('\\', '/');
        }

        private void Install(RuntimeData parsed, Texture2D[] pageTextures, bool premultiplied, bool owned)
        {
            Unload();
            var options = new PlayerOptions
            {
                Animation = string.IsNullOrEmpty(animationName) ? null : animationName,
                Skin = string.IsNullOrEmpty(skinName) ? null : skinName,
                Autoplay = playOnStart,
                Speed = speed,
                Physics = physics,
            };
            var created = new LithePlayer(parsed, options);
            data = parsed;
            player = created;
            pages = pageTextures;
            pagesPremultiplied = premultiplied;
            ownsPages = owned;
            player.OnComplete = name => { if (AnimationFinished != null) AnimationFinished(name); };
            player.OnTap = (box, anim) => { if (Tapped != null) Tapped(box, anim); };
            player.OnEvent = e =>
            {
                if (EventFired == null) return;
                EventFired(new LitheEvent
                {
                    Name = e.Name, Int = (int)e.Int, Float = (float)e.Float, String = e.String, Audio = e.Audio,
                    Volume = (float)e.Volume, Balance = (float)e.Balance, Time = (float)e.Time, Animation = e.Animation, Slot = e.Slot,
                });
            };
            if (autoBlink) player.AutoBlink = true;
            EnsureRenderer();
            builder = new LitheMeshBuilder(this, meshFilter, meshRenderer, pages, pagesPremultiplied);
            Evaluate();
            if (Loaded != null) Loaded();
        }

        /// <summary>Drop the loaded character and free what this component created.</summary>
        public void Unload()
        {
            if (builder != null)
            {
                builder.Dispose();
                builder = null;
            }
            if (ownsPages && pages != null)
            {
                for (int i = 0; i < pages.Length; i++) LitheAtlas.DestroyObject(pages[i]);
            }
            pages = null;
            ownsPages = false;
            player = null;
            data = null;
        }

        private void EnsureRenderer()
        {
            if (meshFilter == null) meshFilter = GetComponent<MeshFilter>();
            if (meshFilter == null) meshFilter = gameObject.AddComponent<MeshFilter>();
            if (meshRenderer == null) meshRenderer = GetComponent<MeshRenderer>();
            if (meshRenderer == null) meshRenderer = gameObject.AddComponent<MeshRenderer>();
            meshRenderer.shadowCastingMode = ShadowCastingMode.Off;
            meshRenderer.receiveShadows = false;
            meshRenderer.lightProbeUsage = LightProbeUsage.Off;
            meshRenderer.reflectionProbeUsage = ReflectionProbeUsage.Off;
        }

        private void OnDestroy()
        {
            Unload();
        }

        // ---- frame ----

        private void LateUpdate()
        {
            if (player == null) return;
            player.Speed = speed;
            player.Physics = physics;
            player.Update(useUnscaledTime ? Time.unscaledDeltaTime : Time.deltaTime);
            builder.Rebuild(player);
        }

        /// <summary>Pose the current moment again and rebuild the mesh without advancing time.</summary>
        public void Evaluate()
        {
            if (player == null) return;
            player.Speed = speed;
            player.Physics = physics;
            player.Evaluate();
            builder.Rebuild(player);
        }

        /// <summary>
        /// Advance by exactly `seconds` of playback time (no clamp, no speed) and rebuild the mesh.
        /// For offline rendering and tests; normal playback happens in LateUpdate.
        /// </summary>
        public void Step(float seconds)
        {
            if (player == null) return;
            player.Physics = physics;
            player.Step(seconds);
            builder.Rebuild(player);
        }

        // ---- playback API (mirrors the web L2DPlayer and the Godot L2DCharacter) ----

        /// <summary>Start a base clip. `fade` crossfades from the current pose; `loop` overrides the clip's own flag.</summary>
        public void Play(string name, float fade = 0f, bool? loop = null, float from = 0f)
        {
            Require().Play(name, new PlayOptions { Fade = fade, Loop = loop, From = from });
        }

        /// <summary>Stop the base clip and return to the setup pose (overlays and parameters still apply).</summary>
        public void Stop()
        {
            Require().Stop();
        }

        /// <summary>
        /// Play an expression or any clip on top of the base clip in a named slot.
        /// Setting a slot again replaces (and with `fade`, crossfades) what was there.
        /// </summary>
        public void SetLayer(object slot, string name, float weight = 1f, float fade = 0f, bool replace = false, bool? loop = null)
        {
            Require().SetLayer(slot, name, new SetLayerOptions { Weight = weight, Fade = fade, Loop = loop, Mode = replace ? LayerMode.Replace : LayerMode.Add });
            if (LayerChanged != null) LayerChanged(slot, name);
        }

        /// <summary>Remove a slot's overlay, optionally fading it out.</summary>
        public void ClearLayer(object slot, float fade = 0f)
        {
            Require().ClearLayer(slot, fade);
            if (LayerChanged != null) LayerChanged(slot, null);
        }

        /// <summary>The clip currently set on a slot, or null.</summary>
        public string GetLayer(object slot)
        {
            return Require().LayerAnimation(slot);
        }

        /// <summary>Set a parameter (clamped to its range). Returns the value actually stored.</summary>
        public float SetParam(string name, float value)
        {
            float stored = (float)Require().SetParam(name, value);
            if (ParamChanged != null) ParamChanged(name, stored);
            return stored;
        }

        public float GetParam(string name)
        {
            return (float)Require().GetParam(name);
        }

        /// <summary>Blink at natural intervals with the character's `blink` clip.</summary>
        public bool AutoBlink
        {
            get { return player != null ? player.AutoBlink : autoBlink; }
            set
            {
                autoBlink = value;
                if (player != null) player.AutoBlink = value;
            }
        }

        public void Pause() { Require().Pause(); }
        public void Resume() { Require().Resume(); }
        /// <summary>Jump the base clip to a time in seconds.</summary>
        public void Seek(float seconds) { Require().Seek(seconds); }

        /// <summary>Switch skin by name; null or empty returns to the default look.</summary>
        public void SetSkin(string name)
        {
            Require().SetSkin(string.IsNullOrEmpty(name) ? null : name);
            skinName = name ?? "";
        }

        // ---- introspection ----

        public string CurrentAnimation { get { return player != null ? player.Animation : null; } }
        public string CurrentSkin { get { return player != null ? player.Skin : null; } }
        public bool IsPlaying { get { return player != null && player.Playing; } }
        /// <summary>Time within the base clip, in seconds.</summary>
        public float PlaybackTime { get { return player != null ? (float)player.Time : 0f; } }
        public float Duration { get { return player != null ? (float)player.Duration : 0f; } }

        /// <summary>Every clip name.</summary>
        public IReadOnlyList<string> AnimationNames { get { return Require().Animations; } }
        /// <summary>Clips meant to be played as the base (body) animation.</summary>
        public IReadOnlyList<string> BaseAnimationNames { get { return Require().BaseAnimations; } }
        /// <summary>Masked clips meant for <see cref="SetLayer"/>.</summary>
        public IReadOnlyList<string> ExpressionNames { get { return Require().Expressions; } }
        public IReadOnlyList<string> SkinNames { get { return Require().Skins; } }
        public IReadOnlyList<ExpressionParameter> Parameters { get { return Require().Parameters; } }

        /// <summary>Rig size in pixels.</summary>
        public Vector2 RigSize { get { return data != null ? new Vector2((float)data.Width, (float)data.Height) : Vector2.zero; } }

        // ---- space conversion, bones, points, taps ----

        /// <summary>Rig pixels (+y down) to this object's local space.</summary>
        public Vector3 RigToLocal(double rigX, double rigY)
        {
            float w = data != null ? (float)data.Width : 0f;
            float h = data != null ? (float)data.Height : 0f;
            return new Vector3(((float)rigX - pivot.x * w) / pixelsPerUnit, ((1f - pivot.y) * h - (float)rigY) / pixelsPerUnit, 0f);
        }

        /// <summary>Rig pixels to world space.</summary>
        public Vector3 RigToWorld(double rigX, double rigY)
        {
            return transform.TransformPoint(RigToLocal(rigX, rigY));
        }

        /// <summary>World space to rig pixels (the point is projected onto the character's plane).</summary>
        public Vector2 WorldToRig(Vector3 world)
        {
            Vector3 local = transform.InverseTransformPoint(world);
            float w = data != null ? (float)data.Width : 0f;
            float h = data != null ? (float)data.Height : 0f;
            return new Vector2(local.x * pixelsPerUnit + pivot.x * w, (1f - pivot.y) * h - local.y * pixelsPerUnit);
        }

        /// <summary>Posed origin of a bone in rig pixels. False if there is no such bone.</summary>
        public bool TryGetBoneRigPosition(string bone, out Vector2 rigPosition)
        {
            rigPosition = Vector2.zero;
            if (player == null) return false;
            int index = player.Skeleton.FindBoneIndex(bone);
            if (index < 0) return false;
            double[] world = player.Skeleton.World[index];
            rigPosition = new Vector2((float)world[4], (float)world[5]);
            return true;
        }

        /// <summary>Posed origin of a bone in world space. False if there is no such bone.</summary>
        public bool TryGetBoneWorldPosition(string bone, out Vector3 worldPosition)
        {
            Vector2 rig;
            bool found = TryGetBoneRigPosition(bone, out rig);
            worldPosition = found ? RigToWorld(rig.x, rig.y) : Vector3.zero;
            return found;
        }

        /// <summary>Posed bone origins in rig pixels, in bone order. Used by the comparison tools.</summary>
        public void GetBoneRigPositions(List<KeyValuePair<string, Vector2d>> output)
        {
            output.Clear();
            if (player == null) return;
            Skeleton sk = player.Skeleton;
            for (int i = 0; i < data.Bones.Length; i++)
            {
                output.Add(new KeyValuePair<string, Vector2d>(data.Bones[i].Name, new Vector2d(sk.World[i][4], sk.World[i][5])));
            }
        }

        /// <summary>
        /// A named attachment point for the current pose: world position and facing in degrees,
        /// counter-clockwise in the character's local XY plane (Unity's convention; the rig's is clockwise).
        /// </summary>
        public bool TryGetPoint(string name, out Vector3 worldPosition, out float localRotationDegrees)
        {
            worldPosition = Vector3.zero;
            localRotationDegrees = 0f;
            if (player == null) return false;
            WorldPoint? p = player.GetPoint(name);
            if (!p.HasValue) return false;
            worldPosition = RigToWorld(p.Value.X, p.Value.Y);
            localRotationDegrees = -(float)p.Value.Rotation;
            return true;
        }

        /// <summary>Names of the bounding boxes under a world-space point.</summary>
        public List<string> HitTest(Vector3 world)
        {
            Vector2 rig = WorldToRig(world);
            return Require().HitTest(rig.x, rig.y);
        }

        /// <summary>
        /// Tap at a world-space point. If a bounding box with a tap reaction is under it, plays the
        /// reaction and returns the box name; otherwise null.
        /// </summary>
        public string Tap(Vector3 world)
        {
            Vector2 rig = WorldToRig(world);
            TapChoice choice = Require().Tap(rig.x, rig.y);
            return choice != null ? choice.Box : null;
        }

        /// <summary>Tap where a screen point's ray meets the character's plane.</summary>
        public string Tap(Camera camera, Vector2 screenPoint)
        {
            Ray ray = camera.ScreenPointToRay(screenPoint);
            var plane = new Plane(transform.forward, transform.position);
            float enter;
            if (!plane.Raycast(ray, out enter)) return null;
            return Tap(ray.GetPoint(enter));
        }

        private LithePlayer Require()
        {
            if (player == null) throw new InvalidOperationException("Lithe: no character is loaded yet (wait for Loaded, or call Load / LoadFromFile first)");
            return player;
        }
    }

    /// <summary>A double-precision 2D point, for comparison dumps.</summary>
    public struct Vector2d
    {
        public double x, y;
        public Vector2d(double x, double y)
        {
            this.x = x;
            this.y = y;
        }
    }
}

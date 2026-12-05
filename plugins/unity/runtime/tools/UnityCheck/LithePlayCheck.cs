// Play-mode smoke test driver for runtimes/unity/tools/unity-check.mjs. The script copies this file
// into the throwaway project (Assets/LitheCheck); LitheBatchCheck.PlayMode builds a scene around it
// and enters play mode. It is not part of the package.
//
// It lets two LitheCharacter components load from StreamingAssets and play by themselves (Start,
// LateUpdate), then checks what a user would hit first and writes <out>/playmode.json:
//   loaded, bones animate, physics contributes, crossfade Play, SetLayer / ClearLayer with fades,
//   world-space hit test and tap, SetSkin after load, a non-empty camera render mid-playback,
//   and no error or exception in the log.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using Lithe;
using UnityEngine;
using UnityEngine.Rendering;
using UnityEngine.Rendering.Universal;

public sealed class LithePlayCheck : MonoBehaviour
{
    public LitheCharacter akane;
    public LitheCharacter twoB;
    public Camera viewCamera;

    private readonly List<string> logErrors = new List<string>();
    private readonly List<string> ignoredEditorErrors = new List<string>();
    private readonly List<string> checks = new List<string>();
    private bool failed;
    private bool finished;
    private string outDir;
    private float startedAt;

    private static string Arg(string name, string fallback)
    {
        string[] args = Environment.GetCommandLineArgs();
        for (int i = 0; i + 1 < args.Length; i++)
        {
            if (args[i] == name) return args[i + 1];
        }
        return fallback;
    }

    private void Awake()
    {
        outDir = Arg("-litheOut", Application.temporaryCachePath);
        Directory.CreateDirectory(outDir);
        Application.logMessageReceived += OnLog;
        // Fixed 1/60 s frames, so the run does not depend on how fast batch mode spins.
        Time.captureFramerate = 60;
        startedAt = Time.realtimeSinceStartup;
    }

    private void OnDestroy()
    {
        Application.logMessageReceived -= OnLog;
    }

    private void OnLog(string condition, string stackTrace, LogType type)
    {
        if (type == LogType.Error || type == LogType.Exception || type == LogType.Assert)
        {
            // The editor's own search indexer can throw while it starts up in a brand-new project
            // (UnityEditor.Search.SearchInit.IndexationOnStartup). That is not the runtime's doing:
            // it is reported, not counted.
            if ((stackTrace ?? "").Contains("UnityEditor.Search.") || condition.Contains("UnityEditor.Search."))
            {
                ignoredEditorErrors.Add(condition.Split((char)10)[0]);
                return;
            }
            logErrors.Add(type + ": " + condition + (type == LogType.Exception ? " | " + stackTrace.Split('\n')[0] : ""));
        }
    }

    private void Check(string name, bool ok, string detail)
    {
        if (!ok) failed = true;
        checks.Add("{\"name\":\"" + Escape(name) + "\",\"ok\":" + (ok ? "true" : "false") + ",\"detail\":\"" + Escape(detail) + "\"}");
        Debug.Log("LithePlayCheck: " + (ok ? "ok   " : "FAIL ") + name + " - " + detail);
    }

    private static string Escape(string s)
    {
        return (s ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\n", " ").Replace("\r", "");
    }

    private void Update()
    {
        if (finished) return;
        // An exception inside the coroutine stops it silently (Unity only logs it), so watch from here.
        if (logErrors.Count > 0)
        {
            Finish();
            return;
        }
        if (Time.realtimeSinceStartup - startedAt > 180f)
        {
            Check("finished in time", false, "the play-mode check did not finish within 180 s");
            Finish();
        }
    }

    private static Vector2d[] Bones(LitheCharacter ch)
    {
        var list = new List<KeyValuePair<string, Vector2d>>();
        ch.GetBoneRigPositions(list);
        var result = new Vector2d[list.Count];
        for (int i = 0; i < result.Length; i++) result[i] = list[i].Value;
        return result;
    }

    private static double MaxMove(Vector2d[] a, Vector2d[] b)
    {
        double worst = 0;
        for (int i = 0; i < a.Length && i < b.Length; i++)
        {
            double dx = a[i].x - b[i].x, dy = a[i].y - b[i].y;
            worst = Math.Max(worst, Math.Sqrt(dx * dx + dy * dy));
        }
        return worst;
    }

    private static string F(double v)
    {
        return v.ToString("0.###", CultureInfo.InvariantCulture);
    }

    private IEnumerator Frames(int n)
    {
        for (int i = 0; i < n; i++) yield return null;
    }

    private IEnumerator Start()
    {
        // ---- loading through Start() and the StreamingAssets coroutine ----
        int waited = 0;
        while ((!akane.IsLoaded || !twoB.IsLoaded) && waited < 1800)
        {
            waited++;
            yield return null;
        }
        Check("akane loaded from StreamingAssets", akane.IsLoaded, akane.IsLoaded ? "after " + waited + " frame(s), clip " + akane.CurrentAnimation : "still not loaded after " + waited + " frames");
        Check("2b_layers loaded from StreamingAssets", twoB.IsLoaded, twoB.IsLoaded ? "clip " + twoB.CurrentAnimation : "not loaded");
        if (!akane.IsLoaded || !twoB.IsLoaded)
        {
            Finish();
            yield break;
        }

        // ---- LateUpdate playback ----
        yield return Frames(5);
        Vector2d[] before = Bones(akane);
        float timeBefore = akane.PlaybackTime;
        yield return Frames(30);
        Vector2d[] after = Bones(akane);
        double moved = MaxMove(before, after);
        Check("idle animates in LateUpdate", akane.IsPlaying && moved > 0.01 && akane.PlaybackTime > timeBefore,
            "playing=" + akane.IsPlaying + ", clip time " + F(timeBefore) + " -> " + F(akane.PlaybackTime) + " s over 30 frames, largest bone move " + F(moved) + " px");
        Mesh mesh = akane.GetComponent<MeshFilter>().sharedMesh;
        Check("mesh is built", mesh != null && mesh.vertexCount > 0 && mesh.subMeshCount > 0,
            mesh != null ? mesh.vertexCount + " vertices, " + mesh.subMeshCount + " submesh(es), bounds " + mesh.bounds.size : "no mesh");

        // ---- physics: the same moment posed with and without it must differ ----
        Vector2d[] withPhysics = Bones(akane);
        akane.physics = false;
        akane.Evaluate();
        Vector2d[] withoutPhysics = Bones(akane);
        akane.physics = true;
        double physicsOffset = MaxMove(withPhysics, withoutPhysics);
        Check("physics is stepping", physicsOffset > 0.01, "largest bone offset between the physics and no-physics pose of the same frame: " + F(physicsOffset) + " px");
        yield return Frames(10);

        // ---- a render in the middle of playback ----
        // (WaitForEndOfFrame never fires in batch mode, so the render is requested from the coroutine.)
        yield return null;
        RenderCheck();

        // ---- crossfade to another clip ----
        string other = null;
        foreach (string name in akane.BaseAnimationNames)
        {
            if (name != akane.CurrentAnimation)
            {
                other = name;
                break;
            }
        }
        if (other == null) Check("crossfade Play()", false, "akane has no second base clip");
        else
        {
            Vector2d[] preFade = Bones(akane);
            akane.Play(other, 0.3f);
            yield return Frames(6);
            Vector2d[] midFade = Bones(akane);
            yield return Frames(30);
            Check("crossfade Play()", akane.CurrentAnimation == other && akane.IsPlaying,
                "to " + other + " over 0.3 s; bones moved " + F(MaxMove(preFade, midFade)) + " px in the first 6 frames; now at " + F(akane.PlaybackTime) + " s");
        }

        // ---- overlay with fades ----
        string expression = akane.ExpressionNames.Count > 0 ? akane.ExpressionNames[0] : null;
        foreach (string name in akane.ExpressionNames)
        {
            if (name == "happy") expression = name;
        }
        if (expression == null) Check("SetLayer / ClearLayer with fade", false, "akane has no expression clip");
        else
        {
            akane.SetLayer("face", expression, 1f, 0.2f);
            yield return Frames(20);
            bool set = akane.GetLayer("face") == expression;
            akane.ClearLayer("face", 0.2f);
            yield return Frames(20);
            bool cleared = akane.GetLayer("face") == null;
            Check("SetLayer / ClearLayer with fade", set && cleared, expression + ": set=" + set + ", cleared after fade=" + cleared);
        }

        // ---- parameters ----
        if (akane.Parameters.Count > 0)
        {
            string p = akane.Parameters[0].Name;
            float stored = akane.SetParam(p, 1000f);
            yield return Frames(3);
            Check("SetParam clamps and holds", Mathf.Approximately(stored, (float)akane.Parameters[0].Max) && Mathf.Approximately(akane.GetParam(p), stored), p + " = " + F(stored));
            akane.SetParam(p, (float)akane.Parameters[0].Default);
        }

        // ---- world-space hit test and tap ----
        if (akane.Data.BoundingBoxes.Length > 0)
        {
            // Rig point (512, 150) is inside akane's head box.
            var headRig = new Vector2(512f, 150f);
            bool hasHead = true;
            Vector3 world = akane.RigToWorld(headRig.x, headRig.y);
            Vector2 back = akane.WorldToRig(world);
            List<string> boxes = akane.HitTest(world);
            string tapped = akane.Tap(world);
            yield return Frames(10);
            Check("world-space hit test and tap", hasHead && boxes.Count > 0 && tapped != null && (back - headRig).magnitude < 0.01f,
                "at rig (" + F(headRig.x) + ", " + F(headRig.y) + "): boxes [" + string.Join(", ", boxes) + "], tap -> " + (tapped ?? "nothing") + ", now playing " + akane.CurrentAnimation);
        }

        // ---- SetSkin after load ----
        if (twoB.SkinNames.Count == 0) Check("SetSkin after load", false, "2b_layers has no skins");
        else
        {
            string skin = twoB.SkinNames[0];
            int verticesBefore = twoB.GetComponent<MeshFilter>().sharedMesh.vertexCount;
            twoB.SetSkin(skin);
            yield return Frames(10);
            bool on = twoB.CurrentSkin == skin;
            int verticesSkin = twoB.GetComponent<MeshFilter>().sharedMesh.vertexCount;
            twoB.SetSkin(null);
            yield return Frames(10);
            bool off = string.IsNullOrEmpty(twoB.CurrentSkin);
            Check("SetSkin after load", on && off && verticesSkin > 0 && twoB.IsPlaying,
                skin + ": on=" + on + ", back to default=" + off + ", vertices " + verticesBefore + " -> " + verticesSkin + " -> " + twoB.GetComponent<MeshFilter>().sharedMesh.vertexCount);
        }

        // ---- pause / resume ----
        akane.Pause();
        float pausedAt = akane.PlaybackTime;
        yield return Frames(5);
        bool held = Mathf.Approximately(akane.PlaybackTime, pausedAt);
        akane.Resume();
        yield return Frames(5);
        Check("Pause / Resume", held && akane.PlaybackTime > pausedAt, "held at " + F(pausedAt) + " s, then " + F(akane.PlaybackTime) + " s");

        Finish();
    }

    private void RenderCheck()
    {
        Vector2 size = akane.RigSize;
        int width = (int)size.x, height = (int)size.y;
        // The character's pivot is its bottom centre (the component's default).
        float ppu = akane.pixelsPerUnit;
        viewCamera.orthographic = true;
        viewCamera.orthographicSize = height / 2f / ppu;
        viewCamera.aspect = (float)width / height;
        viewCamera.transform.position = akane.transform.position + new Vector3(0f, height / 2f / ppu, -10f);
        var rt = new RenderTexture(width, height, 24, RenderTextureFormat.ARGB32, RenderTextureReadWrite.sRGB);
        rt.Create();
        var request = new UniversalRenderPipeline.SingleCameraRequest { destination = rt };
        if (RenderPipeline.SupportsRenderRequest(viewCamera, request)) RenderPipeline.SubmitRenderRequest(viewCamera, request);
        else
        {
            viewCamera.targetTexture = rt;
            viewCamera.Render();
            viewCamera.targetTexture = null;
        }
        RenderTexture previous = RenderTexture.active;
        RenderTexture.active = rt;
        var tex = new Texture2D(width, height, TextureFormat.RGBA32, false);
        tex.ReadPixels(new Rect(0, 0, width, height), 0, 0);
        tex.Apply();
        RenderTexture.active = previous;
        Color32[] pixels = tex.GetPixels32();
        int lit = 0;
        for (int i = 0; i < pixels.Length; i++)
        {
            if (pixels[i].r > 8 || pixels[i].g > 8 || pixels[i].b > 8) lit++;
        }
        File.WriteAllBytes(Path.Combine(outDir, "playmode.png"), tex.EncodeToPNG());
        Destroy(tex);
        rt.Release();
        Destroy(rt);
        double percent = 100.0 * lit / pixels.Length;
        Check("render mid-playback is not empty", percent > 5, F(percent) + " % of " + width + "x" + height + " pixels are not background, at clip time " + F(akane.PlaybackTime) + " s (playmode.png)");
    }

    private void Finish()
    {
        if (finished) return;
        finished = true;
        Check("no errors or exceptions in the log", logErrors.Count == 0, logErrors.Count == 0
            ? "none from the runtime or the scene" + (ignoredEditorErrors.Count > 0 ? " (ignored " + ignoredEditorErrors.Count + " from the editor's search indexer: " + ignoredEditorErrors[0] + ")" : "")
            : logErrors.Count + ": " + string.Join(" || ", logErrors.ToArray()));
        var sb = new StringBuilder();
        sb.Append("{\"ok\":").Append(failed ? "false" : "true").Append(",\"colorSpace\":\"").Append(QualitySettings.activeColorSpace).Append("\",\"checks\":[");
        sb.Append(string.Join(",", checks.ToArray())).Append("]}");
        File.WriteAllText(Path.Combine(outDir, "playmode.json"), sb.ToString());
#if UNITY_EDITOR
        UnityEditor.EditorApplication.Exit(failed ? 4 : 0);
#else
        Application.Quit(failed ? 4 : 0);
#endif
    }
}

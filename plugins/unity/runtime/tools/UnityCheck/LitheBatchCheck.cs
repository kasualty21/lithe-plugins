// Editor entry points for runtimes/unity/tools/unity-check.mjs. That script copies this file into
// a throwaway Unity project (Assets/Editor) and calls it with -executeMethod; it is not part of
// the package.
//
//   -executeMethod LitheBatchCheck.Setup  -litheColorSpace gamma|linear
//       creates a URP asset, makes it the active pipeline and sets the colour space
//   -executeMethod LitheBatchCheck.PlayMode -litheOut <dir> -lithePlayAkane <path> -lithePlay2b <path>   (no -quit)
//       builds a scene and enters play mode; LithePlayCheck.cs runs the checks and exits the editor
//   -executeMethod LitheBatchCheck.Run    -litheCases <cases.json> -litheOut <dir>
//       poses each case through LitheCharacter, writes <dir>/<id>.bones.json (bone world origins
//       in rig pixels) and, for cases with "render": true, <dir>/<id>.png (needs graphics)
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using Lithe;
using Lithe.Core;
using UnityEditor;
using UnityEngine;
using UnityEngine.Rendering;
using UnityEngine.Rendering.Universal;

public static class LitheBatchCheck
{
    private const string PipelineAssetPath = "Assets/LitheCheck/LitheCheckPipeline.asset";
    private const string RendererAssetPath = "Assets/LitheCheck/LitheCheckRenderer.asset";

    private static string Arg(string name, string fallback)
    {
        string[] args = Environment.GetCommandLineArgs();
        for (int i = 0; i + 1 < args.Length; i++)
        {
            if (args[i] == name) return args[i + 1];
        }
        return fallback;
    }

    public static void Setup()
    {
        try
        {
            string space = Arg("-litheColorSpace", "gamma");
            PlayerSettings.colorSpace = space == "linear" ? ColorSpace.Linear : ColorSpace.Gamma;
            Directory.CreateDirectory("Assets/LitheCheck");
            var pipeline = AssetDatabase.LoadAssetAtPath<UniversalRenderPipelineAsset>(PipelineAssetPath);
            if (pipeline == null)
            {
                var rendererData = ScriptableObject.CreateInstance<UniversalRendererData>();
                AssetDatabase.CreateAsset(rendererData, RendererAssetPath);
                pipeline = UniversalRenderPipelineAsset.Create(rendererData);
                AssetDatabase.CreateAsset(pipeline, PipelineAssetPath);
            }
            pipeline.supportsHDR = false;
            pipeline.msaaSampleCount = int.Parse(Arg("-litheMsaa", "1"), CultureInfo.InvariantCulture);
            EditorUtility.SetDirty(pipeline);
            GraphicsSettings.defaultRenderPipeline = pipeline;
            QualitySettings.renderPipeline = pipeline;
            AssetDatabase.SaveAssets();
            Debug.Log("LitheBatchCheck.Setup: colour space " + PlayerSettings.colorSpace + ", pipeline " + GraphicsSettings.defaultRenderPipeline.name + ", msaa " + pipeline.msaaSampleCount);
        }
        catch (Exception e)
        {
            Debug.LogError("LitheBatchCheck.Setup failed: " + e);
            EditorApplication.Exit(3);
        }
    }

    public static void Run()
    {
        try
        {
            string casesPath = Arg("-litheCases", null);
            string outDir = Arg("-litheOut", null);
            if (casesPath == null || outDir == null) throw new ArgumentException("-litheCases and -litheOut are required");
            Directory.CreateDirectory(outDir);
            JsonValue spec = JsonValue.Parse(File.ReadAllText(casesPath));
            Debug.Log("LitheBatchCheck.Run: colour space " + QualitySettings.activeColorSpace + ", pipeline " + (GraphicsSettings.currentRenderPipeline != null ? GraphicsSettings.currentRenderPipeline.name : "none")
                + ", graphics " + SystemInfo.graphicsDeviceType);
            int index = 0;
            foreach (JsonValue c in spec.Get("cases").Items)
            {
                RunCase(c, outDir);
                index++;
            }
            Debug.Log("LitheBatchCheck.Run: " + index + " case(s) done");
        }
        catch (Exception e)
        {
            Debug.LogError("LitheBatchCheck.Run failed: " + e);
            EditorApplication.Exit(3);
        }
    }

    /// <summary>
    /// Builds a scene (camera, two LitheCharacter components with inspector-style settings, the
    /// LithePlayCheck driver), saves it and enters play mode. The driver exits the editor when done,
    /// so this entry point is run without -quit.
    /// </summary>
    public static void PlayMode()
    {
        try
        {
            var scene = UnityEditor.SceneManagement.EditorSceneManager.NewScene(UnityEditor.SceneManagement.NewSceneSetup.EmptyScene, UnityEditor.SceneManagement.NewSceneMode.Single);
            var camGo = new GameObject("Main Camera");
            camGo.tag = "MainCamera";
            var cam = camGo.AddComponent<Camera>();
            cam.orthographic = true;
            cam.orthographicSize = 8f;
            cam.transform.position = new Vector3(0f, 7.68f, -10f);
            cam.clearFlags = CameraClearFlags.SolidColor;
            cam.backgroundColor = Color.black;
            cam.allowHDR = false;

            // Only the source path is set: everything else is the component's default.
            var akane = new GameObject("akane").AddComponent<LitheCharacter>();
            akane.streamingAssetsPath = Arg("-lithePlayAkane", "");
            var twoB = new GameObject("2b_layers").AddComponent<LitheCharacter>();
            twoB.streamingAssetsPath = Arg("-lithePlay2b", "");
            twoB.transform.position = new Vector3(200f, 0f, 0f);

            var driver = new GameObject("LithePlayCheck").AddComponent<LithePlayCheck>();
            driver.akane = akane;
            driver.twoB = twoB;
            driver.viewCamera = cam;

            Directory.CreateDirectory("Assets/LitheCheck");
            if (!UnityEditor.SceneManagement.EditorSceneManager.SaveScene(scene, "Assets/LitheCheck/PlayCheck.unity")) throw new IOException("could not save the play-mode scene");
            Debug.Log("LitheBatchCheck.PlayMode: entering play mode, colour space " + PlayerSettings.colorSpace);
            EditorApplication.EnterPlaymode();
        }
        catch (Exception e)
        {
            Debug.LogError("LitheBatchCheck.PlayMode failed: " + e);
            EditorApplication.Exit(3);
        }
    }

    private static double Number(JsonValue obj, string key, double fallback)
    {
        JsonValue v = obj.Get(key);
        return v != null && v.IsNumber ? v.Number : fallback;
    }

    /// <summary>
    /// Drives the component's StreamingAssets coroutine by hand (there is no player loop in batch
    /// edit mode): each yielded web request is polled until it is done.
    /// </summary>
    private static void LoadThroughStreamingAssets(LitheCharacter ch, string relativePath)
    {
        System.Collections.IEnumerator load = ch.LoadFromStreamingAssets(relativePath);
        var clock = System.Diagnostics.Stopwatch.StartNew();
        while (load.MoveNext())
        {
            var op = load.Current as AsyncOperation;
            while (op != null && !op.isDone)
            {
                if (clock.ElapsedMilliseconds > 60000) throw new TimeoutException("LoadFromStreamingAssets did not finish within 60 s in batch edit mode");
                System.Threading.Thread.Sleep(5);
            }
        }
        if (!ch.IsLoaded) throw new InvalidOperationException("LoadFromStreamingAssets(" + relativePath + ") did not load the character; see the errors above");
        Debug.Log("LitheBatchCheck: loaded " + relativePath + " through UnityWebRequest in " + clock.ElapsedMilliseconds + " ms");
    }

    private static void RunCase(JsonValue c, string outDir)
    {
        string id = c.Get("id").String;
        string anim = c.Get("anim").String;
        var go = new GameObject("LitheCheck " + id);
        Camera cam = null;
        RenderTexture rt = null;
        try
        {
            var ch = go.AddComponent<LitheCharacter>();
            ch.playOnStart = false;
            ch.physics = c.Get("physics") != null && c.Get("physics").Bool;
            ch.animationName = anim == "-" ? "" : anim;
            ch.skinName = c.Get("skin") != null ? c.Get("skin").String : "";
            ch.pivot = new Vector2(0.5f, 0.5f);
            ch.pixelsPerUnit = 100f;
            if (c.Get("mipmaps") != null) ch.mipmaps = c.Get("mipmaps").Bool;
            if (c.Get("streaming") != null) LoadThroughStreamingAssets(ch, c.Get("streaming").String);
            else ch.LoadFromFile(c.Get("json").String);
            if (anim == "-") ch.Stop();
            JsonValue layers = c.Get("layers");
            if (layers != null)
            {
                int n = 0;
                foreach (JsonValue l in layers.Items)
                {
                    ch.SetLayer("check_" + n++, l.Get("name").String, (float)Number(l, "weight", 1), 0f, l.Get("mode") != null && l.Get("mode").String == "replace");
                }
            }
            JsonValue pars = c.Get("params");
            if (pars != null)
            {
                foreach (string key in pars.Keys) ch.SetParam(key, (float)pars.Get(key).Number);
            }
            if (anim != "-") ch.Seek((float)Number(c, "time", 0));
            ch.Evaluate();

            var bones = new List<KeyValuePair<string, Vector2d>>();
            ch.GetBoneRigPositions(bones);
            var sb = new StringBuilder();
            sb.Append("{\"pose\":{\"animation\":\"").Append(anim).Append("\",\"via\":\"Unity LitheCharacter\"},\"bones\":[");
            for (int i = 0; i < bones.Count; i++)
            {
                if (i > 0) sb.Append(',');
                sb.Append("{\"name\":\"").Append(bones[i].Key.Replace("\\", "\\\\").Replace("\"", "\\\"")).Append("\",\"worldOrigin\":[")
                    .Append(bones[i].Value.x.ToString("R", CultureInfo.InvariantCulture)).Append(',')
                    .Append(bones[i].Value.y.ToString("R", CultureInfo.InvariantCulture)).Append("]}");
            }
            sb.Append("],\"submeshes\":").Append(go.GetComponent<MeshFilter>().sharedMesh.subMeshCount)
                .Append(",\"vertices\":").Append(go.GetComponent<MeshFilter>().sharedMesh.vertexCount).Append('}');
            File.WriteAllText(Path.Combine(outDir, id + ".bones.json"), sb.ToString());

            if (c.Get("render") == null || !c.Get("render").Bool) return;
            int width = (int)ch.RigSize.x, height = (int)ch.RigSize.y;
            var camGo = new GameObject("LitheCheck Camera");
            cam = camGo.AddComponent<Camera>();
            cam.orthographic = true;
            cam.orthographicSize = height / 2f / ch.pixelsPerUnit;
            cam.aspect = (float)width / height;
            cam.transform.position = new Vector3(0f, 0f, -10f);
            cam.nearClipPlane = 0.1f;
            cam.farClipPlane = 100f;
            cam.clearFlags = CameraClearFlags.SolidColor;
            cam.backgroundColor = new Color(0f, 0f, 0f, 1f);
            cam.allowHDR = false;
            cam.allowMSAA = true;
            rt = new RenderTexture(width, height, 24, RenderTextureFormat.ARGB32, RenderTextureReadWrite.sRGB);
            rt.antiAliasing = 1;
            rt.Create();
            var request = new UniversalRenderPipeline.SingleCameraRequest { destination = rt };
            if (RenderPipeline.SupportsRenderRequest(cam, request)) RenderPipeline.SubmitRenderRequest(cam, request);
            else
            {
                Debug.LogWarning("LitheBatchCheck: SingleCameraRequest unsupported, using Camera.Render()");
                cam.targetTexture = rt;
                cam.Render();
                cam.targetTexture = null;
            }
            RenderTexture previous = RenderTexture.active;
            RenderTexture.active = rt;
            var tex = new Texture2D(width, height, TextureFormat.RGBA32, false);
            tex.ReadPixels(new Rect(0, 0, width, height), 0, 0);
            tex.Apply();
            RenderTexture.active = previous;
            File.WriteAllBytes(Path.Combine(outDir, id + ".png"), tex.EncodeToPNG());
            UnityEngine.Object.DestroyImmediate(tex);
            Debug.Log("LitheBatchCheck: rendered " + id + " (" + width + "x" + height + ")");
        }
        finally
        {
            if (rt != null)
            {
                rt.Release();
                UnityEngine.Object.DestroyImmediate(rt);
            }
            if (cam != null) UnityEngine.Object.DestroyImmediate(cam.gameObject);
            UnityEngine.Object.DestroyImmediate(go);
        }
    }
}

using System.Collections.Generic;
using Lithe.Core;
using UnityEngine;
using UnityEngine.Rendering;
using BlendMode = Lithe.Core.BlendMode;

namespace Lithe
{
    /// <summary>
    /// Turns the player's draw list into one dynamic mesh.
    ///
    /// Every prepared layer owns a fixed vertex range. Each frame the visible layers are walked
    /// back to front and consecutive layers that share (atlas page, blend mode, clip) become one
    /// submesh with one material, so draw order is the submesh order of a single renderer.
    /// </summary>
    internal sealed class LitheMeshBuilder
    {
        private static readonly int MainTexId = Shader.PropertyToID("_MainTex");
        private static readonly int SrcBlendId = Shader.PropertyToID("_SrcBlend");
        private static readonly int DstBlendId = Shader.PropertyToID("_DstBlend");
        private static readonly int SrcBlendAId = Shader.PropertyToID("_SrcBlendA");
        private static readonly int DstBlendAId = Shader.PropertyToID("_DstBlendA");
        private static readonly int PremultipliedTexId = Shader.PropertyToID("_PremultipliedTex");
        private static readonly int ClipEnabledId = Shader.PropertyToID("_ClipEnabled");
        private static readonly int ClipInvertId = Shader.PropertyToID("_ClipInvert");
        private static readonly int ClipCountId = Shader.PropertyToID("_ClipCount");
        private static readonly int ClipLastId = Shader.PropertyToID("_ClipLast");
        private static readonly int ClipPointsId = Shader.PropertyToID("_ClipPoints");

        private readonly LitheCharacter owner;
        private readonly MeshFilter filter;
        private readonly MeshRenderer renderer;
        private readonly Texture2D[] pages;
        private readonly bool premultiplied;
        private readonly Shader shader;
        private readonly Mesh mesh;

        private int revision = -1;
        private int[] vertexStart = new int[0];
        private Vector3[] positions = new Vector3[0];
        private Vector2[] uvs = new Vector2[0];
        private Vector2[] rigPositions = new Vector2[0];
        private Color[] colors = new Color[0];

        private struct BatchKey
        {
            public int Page, Clip;
            public BlendMode Blend;
        }

        private readonly Dictionary<long, Material> materials = new Dictionary<long, Material>();
        private readonly Dictionary<long, Vector4[]> clipBuffers = new Dictionary<long, Vector4[]>();
        private readonly List<BatchKey> batchKeys = new List<BatchKey>();
        private readonly List<List<int>> batchIndices = new List<List<int>>();
        private readonly List<int> lastOrder = new List<int>();
        private Material[] rendererMaterials = new Material[0];
        private bool clipWarned;

        public LitheMeshBuilder(LitheCharacter owner, MeshFilter filter, MeshRenderer renderer, Texture2D[] pages, bool premultiplied)
        {
            this.owner = owner;
            this.filter = filter;
            this.renderer = renderer;
            this.pages = pages;
            this.premultiplied = premultiplied;
            shader = Resources.Load<Shader>("LitheUnlit");
            if (shader == null) shader = Shader.Find("Lithe/Unlit");
            if (shader == null) Debug.LogError("Lithe: shader \"Lithe/Unlit\" not found", owner);
            mesh = new Mesh { name = "Lithe Character", hideFlags = HideFlags.HideAndDontSave };
            mesh.MarkDynamic();
            filter.sharedMesh = mesh;
        }

        public void Dispose()
        {
            if (filter != null && filter.sharedMesh == mesh) filter.sharedMesh = null;
            if (renderer != null) renderer.sharedMaterials = new Material[0];
            LitheAtlas.DestroyObject(mesh);
            foreach (Material m in materials.Values) LitheAtlas.DestroyObject(m);
            materials.Clear();
        }

        /// <summary>Call after the player posed a frame.</summary>
        public void Rebuild(LithePlayer player)
        {
            RuntimeData data = player.Data;
            bool layout = revision != player.LayersRevision;
            if (layout) BuildLayout(player);

            float ppu = owner.pixelsPerUnit;
            float inv = 1f / ppu;
            float originX = owner.pivot.x * (float)data.Width;
            float originY = (1f - owner.pivot.y) * (float)data.Height;
            List<ActiveLayer> draw = player.DrawList;

            // Positions and tints of the layers drawn this frame. Rig space is +y down, Unity +y up.
            for (int d = 0; d < draw.Count; d++)
            {
                ActiveLayer layer = draw[d];
                int start = vertexStart[layer.Index];
                float[] src = layer.Positions;
                int count = src.Length >> 1;
                var tint = new Color((float)layer.Tint[0], (float)layer.Tint[1], (float)layer.Tint[2], (float)layer.Tint[3]);
                for (int v = 0; v < count; v++)
                {
                    float x = src[v * 2], y = src[v * 2 + 1];
                    positions[start + v] = new Vector3((x - originX) * inv, (originY - y) * inv, 0f);
                    rigPositions[start + v] = new Vector2(x, y);
                    colors[start + v] = tint;
                }
            }

            // Submeshes only change when the set or order of visible layers does.
            bool orderChanged = layout || lastOrder.Count != draw.Count;
            if (!orderChanged)
            {
                for (int d = 0; d < draw.Count; d++)
                {
                    if (lastOrder[d] != draw[d].Index)
                    {
                        orderChanged = true;
                        break;
                    }
                }
            }
            if (orderChanged) BuildBatches(draw);

            mesh.SetVertices(positions);
            mesh.SetColors(colors);
            mesh.SetUVs(1, rigPositions);
            if (layout) mesh.SetUVs(0, uvs);
            if (orderChanged)
            {
                mesh.subMeshCount = batchKeys.Count;
                for (int b = 0; b < batchKeys.Count; b++) mesh.SetTriangles(batchIndices[b], b, false);
                if (rendererMaterials.Length != batchKeys.Count) rendererMaterials = new Material[batchKeys.Count];
                for (int b = 0; b < batchKeys.Count; b++) rendererMaterials[b] = MaterialFor(data, batchKeys[b]);
                renderer.sharedMaterials = rendererMaterials;
            }
            UpdateClips(player);
            if (draw.Count > 0) mesh.RecalculateBounds();
            else mesh.bounds = new Bounds(Vector3.zero, Vector3.zero);
        }

        private void BuildLayout(LithePlayer player)
        {
            revision = player.LayersRevision;
            List<ActiveLayer> layers = player.Layers;
            vertexStart = new int[layers.Count];
            int total = 0;
            for (int i = 0; i < layers.Count; i++)
            {
                vertexStart[i] = total;
                total += layers[i].Mesh.VertexCount;
            }
            positions = new Vector3[total];
            uvs = new Vector2[total];
            rigPositions = new Vector2[total];
            colors = new Color[total];
            for (int i = 0; i < layers.Count; i++)
            {
                double[] src = layers[i].Mesh.Uvs;
                int start = vertexStart[i];
                // The format's v = 0 is the top row of the page; Unity's is the bottom row.
                for (int v = 0; v < src.Length >> 1; v++) uvs[start + v] = new Vector2((float)src[v * 2], 1f - (float)src[v * 2 + 1]);
            }
            mesh.Clear();
            mesh.indexFormat = total > 65535 ? IndexFormat.UInt32 : IndexFormat.UInt16;
            lastOrder.Clear();
        }

        private void BuildBatches(List<ActiveLayer> draw)
        {
            lastOrder.Clear();
            batchKeys.Clear();
            int used = 0;
            for (int d = 0; d < draw.Count; d++)
            {
                ActiveLayer layer = draw[d];
                lastOrder.Add(layer.Index);
                var key = new BatchKey { Page = layer.Mesh.Page, Clip = layer.ClipIndex, Blend = layer.Blend };
                List<int> indices;
                if (used > 0 && Same(batchKeys[used - 1], key)) indices = batchIndices[used - 1];
                else
                {
                    if (batchIndices.Count <= used) batchIndices.Add(new List<int>());
                    indices = batchIndices[used];
                    indices.Clear();
                    batchKeys.Add(key);
                    used++;
                }
                int start = vertexStart[layer.Index];
                int[] tris = layer.Mesh.Triangles;
                for (int t = 0; t < tris.Length; t++) indices.Add(start + tris[t]);
            }
        }

        private static bool Same(BatchKey a, BatchKey b)
        {
            return a.Page == b.Page && a.Clip == b.Clip && a.Blend == b.Blend;
        }

        private Material MaterialFor(RuntimeData data, BatchKey key)
        {
            long id = ((long)key.Page << 40) | ((long)(key.Clip + 1) << 8) | (long)(int)key.Blend;
            Material m;
            if (materials.TryGetValue(id, out m) && m != null) return m;
            m = new Material(shader) { hideFlags = HideFlags.HideAndDontSave };
            m.name = "Lithe p" + key.Page + " " + key.Blend + (key.Clip >= 0 ? " clip " + data.Clips[key.Clip].Name : "");
            m.SetTexture(MainTexId, pages[key.Page]);
            m.SetFloat(PremultipliedTexId, premultiplied ? 1f : 0f);
            UnityEngine.Rendering.BlendMode src, dst, srcA, dstA;
            switch (key.Blend)
            {
                case BlendMode.Additive:
                    src = UnityEngine.Rendering.BlendMode.One; dst = UnityEngine.Rendering.BlendMode.One;
                    srcA = UnityEngine.Rendering.BlendMode.One; dstA = UnityEngine.Rendering.BlendMode.One;
                    break;
                case BlendMode.Multiply:
                    src = UnityEngine.Rendering.BlendMode.DstColor; dst = UnityEngine.Rendering.BlendMode.OneMinusSrcAlpha;
                    srcA = UnityEngine.Rendering.BlendMode.Zero; dstA = UnityEngine.Rendering.BlendMode.One;
                    break;
                case BlendMode.Screen:
                    src = UnityEngine.Rendering.BlendMode.One; dst = UnityEngine.Rendering.BlendMode.OneMinusSrcColor;
                    srcA = UnityEngine.Rendering.BlendMode.One; dstA = UnityEngine.Rendering.BlendMode.OneMinusSrcAlpha;
                    break;
                default:
                    src = UnityEngine.Rendering.BlendMode.One; dst = UnityEngine.Rendering.BlendMode.OneMinusSrcAlpha;
                    srcA = UnityEngine.Rendering.BlendMode.One; dstA = UnityEngine.Rendering.BlendMode.OneMinusSrcAlpha;
                    break;
            }
            m.SetFloat(SrcBlendId, (float)src);
            m.SetFloat(DstBlendId, (float)dst);
            m.SetFloat(SrcBlendAId, (float)srcA);
            m.SetFloat(DstBlendAId, (float)dstA);
            m.SetFloat(ClipEnabledId, key.Clip >= 0 ? 1f : 0f);
            if (key.Clip >= 0)
            {
                m.SetFloat(ClipInvertId, data.Clips[key.Clip].Invert ? 1f : 0f);
                // The first SetVectorArray fixes the array's size for the material's lifetime.
                var buffer = new Vector4[LitheCharacter.MaxClipPoints];
                clipBuffers[id] = buffer;
                m.SetVectorArray(ClipPointsId, buffer);
            }
            materials[id] = m;
            return m;
        }

        /// <summary>Push this frame's clip polygons (rig space) to every material that clips.</summary>
        private void UpdateClips(LithePlayer player)
        {
            RuntimeData data = player.Data;
            for (int b = 0; b < batchKeys.Count; b++)
            {
                BatchKey key = batchKeys[b];
                if (key.Clip < 0) continue;
                long id = ((long)key.Page << 40) | ((long)(key.Clip + 1) << 8) | (long)(int)key.Blend;
                Material m = rendererMaterials[b];
                Vector4[] buffer = clipBuffers[id];
                float[] polygon = player.ClipPolygons[key.Clip];
                int count = polygon != null ? polygon.Length >> 1 : 0;
                if (count > LitheCharacter.MaxClipPoints)
                {
                    if (!clipWarned)
                    {
                        clipWarned = true;
                        Debug.LogWarning("Lithe: clip \"" + data.Clips[key.Clip].Name + "\" has " + count + " points; only the first " + LitheCharacter.MaxClipPoints + " are used", owner);
                    }
                    count = LitheCharacter.MaxClipPoints;
                }
                for (int i = 0; i < count; i++) buffer[i] = new Vector4(polygon[i * 2], polygon[i * 2 + 1], 0f, 0f);
                m.SetFloat(ClipCountId, count);
                m.SetVector(ClipLastId, count > 0 ? buffer[count - 1] : Vector4.zero);
                m.SetVectorArray(ClipPointsId, buffer);
            }
        }
    }
}

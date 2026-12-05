using System;
using System.IO;
using UnityEngine;

namespace Lithe
{
    /// <summary>Loads atlas page images the way the Lithe shader expects them.</summary>
    public static class LitheAtlas
    {
        /// <summary>
        /// Decode PNG (or JPG) bytes into a premultiplied-alpha page texture.
        ///
        /// The pixels are premultiplied on the sRGB bytes, as Lithe's web renderer does on upload,
        /// and the texture is created without sRGB decoding so filtering and mipmaps work on those
        /// premultiplied values; the shader decodes for Linear colour space projects.
        /// Mipmaps are off by default, which is what Lithe's own renderer does and what the pixel
        /// comparison is run with.
        /// </summary>
        public static Texture2D DecodePremultiplied(byte[] imageBytes, string name, bool mipmaps = false)
        {
            if (imageBytes == null) throw new ArgumentNullException("imageBytes");
            var decoded = new Texture2D(2, 2, TextureFormat.RGBA32, false, true);
            try
            {
                if (!decoded.LoadImage(imageBytes, false)) throw new InvalidDataException("Lithe: could not decode atlas image \"" + name + "\"");
                Color32[] pixels = decoded.GetPixels32();
                for (int i = 0; i < pixels.Length; i++)
                {
                    Color32 c = pixels[i];
                    if (c.a == 255) continue;
                    // Round to nearest, as a browser's premultiplied upload does.
                    c.r = (byte)((c.r * c.a + 127) / 255);
                    c.g = (byte)((c.g * c.a + 127) / 255);
                    c.b = (byte)((c.b * c.a + 127) / 255);
                    pixels[i] = c;
                }
                var page = new Texture2D(decoded.width, decoded.height, TextureFormat.RGBA32, mipmaps, true);
                page.name = name;
                page.wrapMode = TextureWrapMode.Clamp;
                page.filterMode = mipmaps ? FilterMode.Trilinear : FilterMode.Bilinear;
                page.hideFlags = HideFlags.HideAndDontSave;
                page.SetPixels32(pixels);
                page.Apply(mipmaps, true);
                return page;
            }
            finally
            {
                DestroyObject(decoded);
            }
        }

        internal static void DestroyObject(UnityEngine.Object obj)
        {
            if (obj == null) return;
            if (Application.isPlaying) UnityEngine.Object.Destroy(obj);
            else UnityEngine.Object.DestroyImmediate(obj);
        }
    }
}

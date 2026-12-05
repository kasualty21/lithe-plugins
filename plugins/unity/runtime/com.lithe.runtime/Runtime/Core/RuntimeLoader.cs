using System;
using System.Collections.Generic;
using System.Globalization;

namespace Lithe.Core
{
    /// <summary>Reads a `.l2d.json` runtime export (schema v1 or v2) into <see cref="RuntimeData"/>.</summary>
    public static class RuntimeLoader
    {
        /// <summary>Parse the text of a `.l2d.json` file. Throws FormatException on anything that is not a runtime export.</summary>
        public static RuntimeData Parse(string json)
        {
            JsonValue root = JsonValue.Parse(json);
            if (!root.IsObject) throw new FormatException("Lithe: runtime file is not a JSON object");
            string format = Str(root.Get("format"), null);
            if (format != RuntimeData.Format)
            {
                throw new FormatException("Lithe: not an exported runtime file (format \"" + (format ?? "undefined") +
                    "\"). Export it with \"lithe export\" (.l2d.json; the binary .l2db is not supported by this runtime).");
            }
            JsonValue versionValue = root.Get("version");
            double version = versionValue != null && versionValue.IsNumber ? versionValue.Number : double.NaN;
            if (version != 1 && version != RuntimeData.CurrentVersion)
            {
                throw new FormatException("Lithe: runtime format version " + version.ToString(CultureInfo.InvariantCulture) +
                    " is not supported, this runtime reads versions 1 and 2");
            }

            var data = new RuntimeData();
            data.Version = (int)version;
            data.Name = Str(root.Get("name"), "");
            data.Width = Num(root.Get("width"), 0);
            data.Height = Num(root.Get("height"), 0);

            JsonValue atlas = root.Get("atlas");
            data.Pages = Map(atlas != null ? atlas.Get("pages") : null, delegate (JsonValue p)
            {
                return new AtlasPage { Image = Str(p.Get("image"), ""), Width = (int)Num(p.Get("width"), 0), Height = (int)Num(p.Get("height"), 0) };
            });

            data.Bones = Map(root.Get("bones"), ReadBone);
            int boneCount = data.Bones.Length;
            int pageCount = data.Pages.Length;
            data.Layers = Map(root.Get("layers"), delegate (JsonValue l)
            {
                var layer = new RuntimeLayer();
                layer.Name = Str(l.Get("name"), "");
                layer.Mesh = ReadMesh(l.Get("mesh"), boneCount, pageCount, "layer \"" + layer.Name + "\"");
                layer.Visible = OptBool(l.Get("visible"));
                layer.Color = ReadColor(l.Get("color"));
                layer.Blend = ReadBlend(l.Get("blend"));
                return layer;
            });
            data.Animations = Map(root.Get("animations"), ReadAnimation);
            data.Parameters = Map(root.Get("parameters"), delegate (JsonValue p)
            {
                return new ExpressionParameter
                {
                    Name = Str(p.Get("name"), ""),
                    Min = Num(p.Get("min"), 0),
                    Max = Num(p.Get("max"), 0),
                    Default = Num(p.Get("default"), 0),
                    Animation = Str(p.Get("animation"), ""),
                };
            });
            data.Skins = Map(root.Get("skins"), delegate (JsonValue s)
            {
                var skin = new RuntimeSkin { Name = Str(s.Get("name"), "") };
                JsonValue layers = s.Get("layers");
                if (layers != null && layers.IsObject)
                {
                    for (int i = 0; i < layers.Keys.Count; i++)
                    {
                        string key = layers.Keys[i];
                        JsonValue o = layers.Get(key);
                        var entry = new RuntimeSkinLayer { Visible = OptBool(o.Get("visible")) };
                        JsonValue mesh = o.Get("mesh");
                        if (mesh != null && mesh.IsObject) entry.Mesh = ReadMesh(mesh, boneCount, pageCount, "skin \"" + skin.Name + "\" layer \"" + key + "\"");
                        skin.Layers[key] = entry;
                    }
                }
                return skin;
            });
            data.Ik = Map(root.Get("ik"), delegate (JsonValue c)
            {
                return new IkData
                {
                    Name = Str(c.Get("name"), ""),
                    Bones = Strings(c.Get("bones")),
                    Target = Str(c.Get("target"), ""),
                    Mix = Num(c.Get("mix"), 0),
                    Bend = Num(c.Get("bend"), 1) == -1 ? -1 : 1,
                    FitScale = Str(c.Get("fit"), null) == "scale",
                    Stretch = OptBool(c.Get("stretch")),
                    Compress = OptBool(c.Get("compress")),
                    Uniform = Truthy(c.Get("uniform")),
                    Order = OptFinite(c.Get("order")),
                };
            });
            data.Transforms = Map(root.Get("transforms"), delegate (JsonValue c)
            {
                return new TransformConstraintData
                {
                    Name = Str(c.Get("name"), ""),
                    Bone = Str(c.Get("bone"), ""),
                    Target = Str(c.Get("target"), ""),
                    Rotate = Num(c.Get("rotate"), 0),
                    Translate = Num(c.Get("translate"), 0),
                    Scale = Num(c.Get("scale"), 0),
                    Order = OptFinite(c.Get("order")),
                };
            });
            data.Follows = Map(root.Get("follows"), delegate (JsonValue c)
            {
                var f = new FollowConstraintData
                {
                    Name = Str(c.Get("name"), ""),
                    Bones = Strings(c.Get("bones")),
                    Target = Str(c.Get("target"), ""),
                    Local = Truthy(c.Get("local")),
                    Relative = Truthy(c.Get("relative")),
                    Order = OptFinite(c.Get("order")),
                };
                JsonValue o = c.Get("offset");
                JsonValue m = c.Get("mix");
                string[] offsetNames = { "rotation", "x", "y", "scaleX", "scaleY", "shearY" };
                string[] mixNames = { "rotate", "x", "y", "scaleX", "scaleY", "shearY" };
                for (int i = 0; i < 6; i++)
                {
                    f.Offset[i] = o != null ? Num(o.Get(offsetNames[i]), 0) : 0;
                    f.Mix[i] = m != null ? Num(m.Get(mixNames[i]), 0) : 0;
                }
                return f;
            });
            data.Physics = Map(root.Get("physics"), delegate (JsonValue c)
            {
                return new PhysicsData
                {
                    Name = Str(c.Get("name"), ""),
                    Bone = Str(c.Get("bone"), ""),
                    Strength = Num(c.Get("strength"), 0),
                    Damping = Num(c.Get("damping"), 0),
                    Mix = Num(c.Get("mix"), 0),
                    Gravity = Num(c.Get("gravity"), 0),
                    Wind = Num(c.Get("wind"), 0),
                    WindGust = Num(c.Get("windGust"), 0),
                    WindFreq = Num(c.Get("windFreq"), 0),
                    WindPhase = Num(c.Get("windPhase"), 0),
                    Limit = Num(c.Get("limit"), 0),
                    Rotate = Num(c.Get("rotate"), 1),
                    Translate = Num(c.Get("translate"), 0),
                    Scale = Num(c.Get("scale"), 0),
                    Volume = Truthy(c.Get("volume")),
                    LimitTranslate = Num(c.Get("limitTranslate"), 0),
                    LimitScale = Num(c.Get("limitScale"), 0),
                };
            });
            data.Paths = Map(root.Get("paths"), delegate (JsonValue p)
            {
                return new PathData { Name = Str(p.Get("name"), ""), Points = Map(p.Get("points"), ReadPathPoint) };
            });
            data.PathConstraints = Map(root.Get("pathConstraints"), delegate (JsonValue c)
            {
                return new PathConstraintData
                {
                    Name = Str(c.Get("name"), ""),
                    Path = Str(c.Get("path"), ""),
                    Bones = Strings(c.Get("bones")),
                    Position = Num(c.Get("position"), 0),
                    Spacing = Str(c.Get("spacing"), ""),
                    Mix = Num(c.Get("mix"), 0),
                };
            });
            data.Clips = Map(root.Get("clips"), delegate (JsonValue c)
            {
                return new ClipData
                {
                    Name = Str(c.Get("name"), ""),
                    Points = Map(c.Get("points"), ReadPathPoint),
                    Layers = Strings(c.Get("layers")),
                    Invert = Truthy(c.Get("invert")),
                };
            });
            data.Points = Map(root.Get("points"), delegate (JsonValue p)
            {
                return new PointData
                {
                    Name = Str(p.Get("name"), ""),
                    Bone = Str(p.Get("bone"), ""),
                    X = Num(p.Get("x"), 0),
                    Y = Num(p.Get("y"), 0),
                    Rotation = Num(p.Get("rotation"), 0),
                };
            });
            data.BoundingBoxes = Map(root.Get("boundingBoxes"), delegate (JsonValue b)
            {
                var box = new BoundingBoxData { Name = Str(b.Get("name"), ""), Points = Map(b.Get("points"), ReadPathPoint) };
                JsonValue tap = b.Get("tap");
                if (tap != null && tap.IsObject)
                {
                    box.Tap = new TapReaction { Anims = Strings(tap.Get("anims")), Next = Str(tap.Get("next"), null), Fade = OptNum(tap.Get("fade")) };
                }
                return box;
            });
            data.Events = Map(root.Get("events"), delegate (JsonValue e)
            {
                return new EventData
                {
                    Name = Str(e.Get("name"), ""),
                    Int = OptNum(e.Get("int")),
                    Float = OptNum(e.Get("float")),
                    String = Str(e.Get("string"), null),
                    Audio = Str(e.Get("audio"), null),
                    Volume = OptNum(e.Get("volume")),
                    Balance = OptNum(e.Get("balance")),
                };
            });
            data.Warps = Map(root.Get("warps"), delegate (JsonValue w)
            {
                return new WarpDeformerData
                {
                    Name = Str(w.Get("name"), ""),
                    Parent = Str(w.Get("parent"), null),
                    Layers = Strings(w.Get("layers")),
                    X = Num(w.Get("x"), 0),
                    Y = Num(w.Get("y"), 0),
                    Width = Num(w.Get("width"), 0),
                    Height = Num(w.Get("height"), 0),
                    Cols = (int)Num(w.Get("cols"), 0),
                    Rows = (int)Num(w.Get("rows"), 0),
                    Falloff = Num(w.Get("falloff"), 0),
                    Order = OptFinite(w.Get("order")),
                };
            });
            return data;
        }

        private static BoneData ReadBone(JsonValue b)
        {
            var bone = new BoneData
            {
                Name = Str(b.Get("name"), ""),
                Parent = Str(b.Get("parent"), null),
                X = Num(b.Get("x"), 0),
                Y = Num(b.Get("y"), 0),
                Rotation = Num(b.Get("rotation"), 0),
                ScaleX = Num(b.Get("scaleX"), 1),
                ScaleY = Num(b.Get("scaleY"), 1),
                Length = Num(b.Get("length"), 0),
                ShearX = Num(b.Get("shearX"), 0),
                ShearY = Num(b.Get("shearY"), 0),
            };
            switch (Str(b.Get("inherit"), "normal"))
            {
                case "normal": bone.Inherit = BoneInherit.Normal; break;
                case "onlyTranslation": bone.Inherit = BoneInherit.OnlyTranslation; break;
                case "noRotationOrReflection": bone.Inherit = BoneInherit.NoRotationOrReflection; break;
                case "noScale": bone.Inherit = BoneInherit.NoScale; break;
                case "noScaleOrReflection": bone.Inherit = BoneInherit.NoScaleOrReflection; break;
                default: throw new FormatException("Lithe: bone \"" + bone.Name + "\" has unknown inherit mode \"" + Str(b.Get("inherit"), "") + "\"");
            }
            return bone;
        }

        private static RuntimeMesh ReadMesh(JsonValue m, int boneCount, int pageCount, string label)
        {
            if (m == null || !m.IsObject) throw new FormatException("Lithe: " + label + " has no mesh");
            var mesh = new RuntimeMesh();
            mesh.Vertices = Numbers(m.Get("vertices"));
            mesh.Uvs = Numbers(m.Get("uvs"));
            double[] tris = Numbers(m.Get("triangles"));
            int vertexCount = mesh.Vertices.Length >> 1;
            mesh.Triangles = new int[tris.Length];
            for (int i = 0; i < tris.Length; i++)
            {
                int t = (int)tris[i];
                if (t < 0 || t >= vertexCount) throw new FormatException("Lithe: " + label + " has a triangle index out of range");
                mesh.Triangles[i] = t;
            }
            if (mesh.Uvs.Length != mesh.Vertices.Length) throw new FormatException("Lithe: " + label + " has mismatched vertices and uvs");
            JsonValue weights = m.Get("weights");
            if (weights == null || !weights.IsArray || weights.Count != vertexCount)
            {
                throw new FormatException("Lithe: " + label + " needs one weight list per vertex");
            }
            mesh.WeightStart = new int[vertexCount + 1];
            int total = 0;
            for (int v = 0; v < vertexCount; v++) total += weights[v].Count >> 1;
            mesh.WeightBones = new int[total];
            mesh.WeightValues = new double[total];
            int o = 0;
            for (int v = 0; v < vertexCount; v++)
            {
                JsonValue w = weights[v];
                mesh.WeightStart[v] = o;
                for (int k = 0; k + 1 < w.Count; k += 2)
                {
                    int bone = (int)Num(w[k], -1);
                    if (bone < 0 || bone >= boneCount) throw new FormatException("Lithe: " + label + " is weighted to a bone index out of range");
                    mesh.WeightBones[o] = bone;
                    mesh.WeightValues[o] = Num(w[k + 1], 0);
                    o++;
                }
            }
            mesh.WeightStart[vertexCount] = o;
            mesh.Page = (int)Num(m.Get("page"), 0);
            if (mesh.Page < 0 || mesh.Page >= pageCount) throw new FormatException("Lithe: " + label + " uses atlas page " + mesh.Page.ToString(CultureInfo.InvariantCulture) + ", which does not exist");
            return mesh;
        }

        private static AnimationData ReadAnimation(JsonValue a)
        {
            var anim = new AnimationData();
            anim.Name = Str(a.Get("name"), "");
            anim.Duration = Num(a.Get("duration"), 0);
            anim.Loop = Truthy(a.Get("loop"));

            var tracks = new List<Track>();
            JsonValue jt = a.Get("tracks");
            if (jt != null && jt.IsArray)
            {
                for (int i = 0; i < jt.Count; i++)
                {
                    int prop = BoneProp.FromName(Str(jt[i].Get("prop"), ""));
                    if (prop < 0) continue; // unknown property: nothing can sample it
                    tracks.Add(new Track { Bone = Str(jt[i].Get("bone"), ""), Prop = prop, Keys = ReadKeys(jt[i].Get("keys")) });
                }
            }
            anim.Tracks = tracks.ToArray();

            JsonValue mask = a.Get("mask");
            if (mask != null && mask.IsObject)
            {
                anim.Mask = new AnimationMask { Bones = Strings(mask.Get("bones")), Layers = Strings(mask.Get("layers")) };
            }

            JsonValue ct = a.Get("constraintTracks");
            if (ct != null && ct.IsArray)
            {
                var list = new List<ConstraintTrack>();
                for (int i = 0; i < ct.Count; i++)
                {
                    int prop = ConstraintProp.FromName(Str(ct[i].Get("prop"), ""));
                    if (prop < 0) continue;
                    var track = new ConstraintTrack { Constraint = Str(ct[i].Get("constraint"), ""), Prop = prop, Keys = ReadKeys(ct[i].Get("keys")) };
                    JsonValue flags = ct[i].Get("flags");
                    if (flags != null && flags.IsArray)
                    {
                        track.Flags = Map(flags, delegate (JsonValue f)
                        {
                            var key = new IkFlagKey { T = Num(f.Get("t"), 0), Stretch = OptBool(f.Get("stretch")), Compress = OptBool(f.Get("compress")) };
                            double? bend = OptNum(f.Get("bend"));
                            if (bend.HasValue) key.Bend = bend.Value == -1 ? -1 : 1;
                            return key;
                        });
                    }
                    list.Add(track);
                }
                anim.ConstraintTracks = list.ToArray();
            }

            JsonValue deforms = a.Get("deforms");
            if (deforms != null && deforms.IsArray)
            {
                anim.Deforms = Map(deforms, delegate (JsonValue d)
                {
                    return new DeformTrack
                    {
                        Layer = Str(d.Get("layer"), ""),
                        Keys = Map(d.Get("keys"), delegate (JsonValue k)
                        {
                            return new DeformKey { T = Num(k.Get("t"), 0), Offsets = Numbers(k.Get("offsets")), Curve = ReadCurve(k.Get("curve")) };
                        }),
                    };
                });
            }

            JsonValue warps = a.Get("warps");
            if (warps != null && warps.IsObject)
            {
                anim.Warps = new Dictionary<string, WarpTrack>(StringComparer.Ordinal);
                for (int i = 0; i < warps.Keys.Count; i++)
                {
                    JsonValue w = warps.Get(warps.Keys[i]);
                    anim.Warps[warps.Keys[i]] = new WarpTrack
                    {
                        Keys = Map(w != null ? w.Get("keys") : null, delegate (JsonValue k)
                        {
                            return new WarpKey { Time = Num(k.Get("time"), 0), Deltas = Numbers(k.Get("deltas")), Curve = ReadCurve(k.Get("curve")) };
                        }),
                    };
                }
            }

            JsonValue layerTracks = a.Get("layerTracks");
            if (layerTracks != null && layerTracks.IsArray)
            {
                anim.LayerTracks = Map(layerTracks, delegate (JsonValue t)
                {
                    var track = new LayerTrack { Layer = Str(t.Get("layer"), "") };
                    JsonValue vis = t.Get("visible");
                    if (vis != null && vis.IsArray)
                    {
                        track.Visible = Map(vis, delegate (JsonValue k) { return new VisibleKey { T = Num(k.Get("t"), 0), V = Truthy(k.Get("v")) }; });
                    }
                    JsonValue col = t.Get("color");
                    if (col != null && col.IsArray)
                    {
                        track.Color = Map(col, delegate (JsonValue k)
                        {
                            return new ColorKey { T = Num(k.Get("t"), 0), V = ReadColor(k.Get("v")) ?? new double[] { 1, 1, 1, 1 }, Curve = ReadCurve(k.Get("curve")) };
                        });
                    }
                    return track;
                });
            }

            JsonValue drawOrder = a.Get("drawOrder");
            if (drawOrder != null && drawOrder.IsArray)
            {
                anim.DrawOrder = Map(drawOrder, delegate (JsonValue k) { return new DrawOrderKey { T = Num(k.Get("t"), 0), Order = Strings(k.Get("order")) }; });
            }

            JsonValue events = a.Get("events");
            if (events != null && events.IsArray)
            {
                anim.Events = Map(events, delegate (JsonValue k)
                {
                    return new EventKey
                    {
                        T = Num(k.Get("t"), 0),
                        Event = Str(k.Get("event"), ""),
                        Int = OptNum(k.Get("int")),
                        Float = OptNum(k.Get("float")),
                        String = Str(k.Get("string"), null),
                        Volume = OptNum(k.Get("volume")),
                        Balance = OptNum(k.Get("balance")),
                    };
                });
            }
            return anim;
        }

        private static Keyframe[] ReadKeys(JsonValue keys)
        {
            if (keys == null || !keys.IsArray) return new Keyframe[0];
            var result = new Keyframe[keys.Count];
            for (int i = 0; i < result.Length; i++)
            {
                JsonValue k = keys[i];
                result[i].T = Num(k.Get("t"), 0);
                result[i].V = Num(k.Get("v"), 0);
                result[i].Curve = ReadCurve(k.Get("curve"));
            }
            return result;
        }

        private static Curve ReadCurve(JsonValue c)
        {
            var curve = new Curve();
            if (c == null) return curve;
            if (c.IsString)
            {
                if (c.String == "stepped") curve.Type = CurveType.Stepped;
                return curve;
            }
            if (c.IsArray && c.Count >= 4)
            {
                curve.Type = CurveType.Bezier;
                curve.X1 = Num(c[0], 0);
                curve.Y1 = Num(c[1], 0);
                curve.X2 = Num(c[2], 0);
                curve.Y2 = Num(c[3], 0);
            }
            return curve;
        }

        private static PathPoint ReadPathPoint(JsonValue p)
        {
            return new PathPoint { Bone = Str(p.Get("bone"), ""), X = Num(p.Get("x"), 0), Y = Num(p.Get("y"), 0) };
        }

        private static double[] ReadColor(JsonValue c)
        {
            if (c == null || !c.IsArray || c.Count < 4) return null;
            return new[] { Num(c[0], 1), Num(c[1], 1), Num(c[2], 1), Num(c[3], 1) };
        }

        private static BlendMode ReadBlend(JsonValue b)
        {
            switch (Str(b, "normal"))
            {
                case "additive": return BlendMode.Additive;
                case "multiply": return BlendMode.Multiply;
                case "screen": return BlendMode.Screen;
                default: return BlendMode.Normal;
            }
        }

        private static T[] Map<T>(JsonValue array, Func<JsonValue, T> read)
        {
            if (array == null || !array.IsArray) return new T[0];
            var result = new T[array.Count];
            for (int i = 0; i < result.Length; i++) result[i] = read(array[i]);
            return result;
        }

        private static double Num(JsonValue v, double fallback)
        {
            return v != null && v.IsNumber ? v.Number : fallback;
        }

        private static double? OptNum(JsonValue v)
        {
            return v != null && v.IsNumber ? (double?)v.Number : null;
        }

        private static double? OptFinite(JsonValue v)
        {
            if (v == null || !v.IsNumber || double.IsNaN(v.Number) || double.IsInfinity(v.Number)) return null;
            return v.Number;
        }

        private static string Str(JsonValue v, string fallback)
        {
            return v != null && v.IsString ? v.String : fallback;
        }

        private static bool? OptBool(JsonValue v)
        {
            if (v == null || v.IsNull) return null;
            return Truthy(v);
        }

        private static bool Truthy(JsonValue v)
        {
            if (v == null) return false;
            switch (v.Kind)
            {
                case JsonKind.Bool: return v.Bool;
                case JsonKind.Number: return v.Number != 0 && !double.IsNaN(v.Number);
                case JsonKind.String: return v.String.Length > 0;
                case JsonKind.Null: return false;
                default: return true;
            }
        }

        private static string[] Strings(JsonValue v)
        {
            if (v == null || !v.IsArray) return new string[0];
            var result = new string[v.Count];
            for (int i = 0; i < result.Length; i++) result[i] = Str(v[i], "");
            return result;
        }

        private static double[] Numbers(JsonValue v)
        {
            if (v == null || !v.IsArray) return new double[0];
            var result = new double[v.Count];
            for (int i = 0; i < result.Length; i++) result[i] = Num(v[i], 0);
            return result;
        }
    }
}

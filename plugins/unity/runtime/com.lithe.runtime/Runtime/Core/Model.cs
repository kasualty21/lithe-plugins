using System;
using System.Collections.Generic;

// The Lithe runtime format (`*.l2d.json`, format "l2d-runtime", schema versions 1 and 2), as plain
// data. Mirrors src/runtime/format.ts and the parts of src/core/types.ts it carries.
//
// Conventions, identical to the TypeScript core:
//  - Rig space is pixels, +x right, +y DOWN.
//  - Rotations are DEGREES, positive = clockwise on screen.
//  - A 2D affine matrix is double[6] { a, b, c, d, tx, ty } meaning
//        x' = a*x + c*y + tx
//        y' = b*x + d*y + ty
namespace Lithe.Core
{
    public enum BoneInherit { Normal, OnlyTranslation, NoRotationOrReflection, NoScale, NoScaleOrReflection }

    public enum BlendMode { Normal, Additive, Multiply, Screen }

    public enum CurveType : byte { Linear, Stepped, Bezier }

    public enum LayerMode { Add, Replace }

    /// <summary>Indices of the animatable local bone properties (same order as the TS POSE_PROPERTIES).</summary>
    public static class BoneProp
    {
        public const int X = 0;
        public const int Y = 1;
        public const int Rotation = 2;
        public const int ShearX = 3;
        public const int ShearY = 4;
        public const int ScaleX = 5;
        public const int ScaleY = 6;
        public const int Count = 7;

        /// <summary>Index for a property name, or -1 when unknown.</summary>
        public static int FromName(string name)
        {
            switch (name)
            {
                case "x": return X;
                case "y": return Y;
                case "rotation": return Rotation;
                case "shearX": return ShearX;
                case "shearY": return ShearY;
                case "scaleX": return ScaleX;
                case "scaleY": return ScaleY;
                default: return -1;
            }
        }
    }

    /// <summary>Constraint track properties: 'mix' (IK) then the six follow mix components in solver order.</summary>
    public static class ConstraintProp
    {
        public const int Mix = 0;
        public const int Rotate = 1;
        public const int X = 2;
        public const int Y = 3;
        public const int ScaleX = 4;
        public const int ScaleY = 5;
        public const int ShearY = 6;
        public const int Count = 7;
        /// <summary>Number of follow mix components (FOLLOW_MIX_PROPERTIES).</summary>
        public const int FollowCount = 6;

        public static int FromName(string name)
        {
            switch (name)
            {
                case "mix": return Mix;
                case "rotate": return Rotate;
                case "x": return X;
                case "y": return Y;
                case "scaleX": return ScaleX;
                case "scaleY": return ScaleY;
                case "shearY": return ShearY;
                default: return -1;
            }
        }
    }

    /// <summary>Interpolation from one key to the next. Bezier control points are CSS cubic-bezier style.</summary>
    public struct Curve
    {
        public CurveType Type;
        public double X1, Y1, X2, Y2;
    }

    public sealed class BoneData
    {
        public string Name;
        /// <summary>Parent bone name, or null for a root.</summary>
        public string Parent;
        public double X, Y, Rotation;
        public double ScaleX = 1, ScaleY = 1;
        public double Length;
        public double ShearX, ShearY;
        public BoneInherit Inherit;

        /// <summary>Setup value of a property by BoneProp index.</summary>
        public double Setup(int prop)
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
    }

    /// <summary>A mesh with rig-space setup vertices and atlas-page UVs.</summary>
    public sealed class RuntimeMesh
    {
        /// <summary>Flat [x0, y0, x1, y1, ...] in rig space at the setup pose.</summary>
        public double[] Vertices;
        /// <summary>Flat [u0, v0, ...], 0..1 across the atlas page; v = 0 is the TOP row of the image.</summary>
        public double[] Uvs;
        public int[] Triangles;
        /// <summary>Vertex v is influenced by entries WeightStart[v] .. WeightStart[v + 1] - 1.</summary>
        public int[] WeightStart;
        public int[] WeightBones;
        public double[] WeightValues;
        /// <summary>Index into RuntimeData.Pages.</summary>
        public int Page;

        public int VertexCount { get { return Vertices.Length >> 1; } }
    }

    public sealed class RuntimeLayer
    {
        public string Name;
        public RuntimeMesh Mesh;
        /// <summary>Null = omitted (true).</summary>
        public bool? Visible;
        /// <summary>[r, g, b, a] 0..1, or null for white.</summary>
        public double[] Color;
        public BlendMode Blend;
    }

    public sealed class RuntimeSkinLayer
    {
        public bool? Visible;
        public RuntimeMesh Mesh;
    }

    public sealed class RuntimeSkin
    {
        public string Name;
        public Dictionary<string, RuntimeSkinLayer> Layers = new Dictionary<string, RuntimeSkinLayer>(StringComparer.Ordinal);
    }

    public sealed class AtlasPage
    {
        /// <summary>Image file name, relative to the JSON file.</summary>
        public string Image;
        public int Width, Height;
    }

    public struct Keyframe
    {
        public double T;
        public double V;
        public Curve Curve;
    }

    public sealed class Track
    {
        public string Bone;
        /// <summary>A BoneProp index.</summary>
        public int Prop;
        public Keyframe[] Keys;
    }

    public sealed class DeformKey
    {
        public double T;
        public double[] Offsets;
        public Curve Curve;
    }

    public sealed class DeformTrack
    {
        public string Layer;
        public DeformKey[] Keys;
    }

    public sealed class WarpKey
    {
        public double Time;
        public double[] Deltas;
        public Curve Curve;
    }

    public sealed class WarpTrack
    {
        public WarpKey[] Keys;
    }

    public struct VisibleKey
    {
        public double T;
        public bool V;
    }

    public sealed class ColorKey
    {
        public double T;
        public double[] V;
        public Curve Curve;
    }

    public sealed class LayerTrack
    {
        public string Layer;
        /// <summary>Null when the track has no visibility keys.</summary>
        public VisibleKey[] Visible;
        /// <summary>Null when the track has no colour keys.</summary>
        public ColorKey[] Color;
    }

    public sealed class IkFlagKey
    {
        public double T;
        public int? Bend;
        public bool? Stretch;
        public bool? Compress;
    }

    public sealed class ConstraintTrack
    {
        public string Constraint;
        /// <summary>A ConstraintProp index.</summary>
        public int Prop;
        public Keyframe[] Keys;
        /// <summary>IK only; null when absent.</summary>
        public IkFlagKey[] Flags;
    }

    public sealed class DrawOrderKey
    {
        public double T;
        public string[] Order;
    }

    public sealed class EventKey
    {
        public double T;
        public string Event;
        public double? Int;
        public double? Float;
        public string String;
        public double? Volume;
        public double? Balance;
    }

    public sealed class EventData
    {
        public string Name;
        public double? Int;
        public double? Float;
        public string String;
        public string Audio;
        public double? Volume;
        public double? Balance;
    }

    public sealed class AnimationMask
    {
        /// <summary>Named bones (descendants are selected too). Empty when omitted.</summary>
        public string[] Bones = new string[0];
        /// <summary>Named layers. Empty when omitted.</summary>
        public string[] Layers = new string[0];
    }

    public sealed class AnimationData
    {
        public string Name = "";
        public double Duration;
        public bool Loop;
        public Track[] Tracks = new Track[0];
        public AnimationMask Mask;
        public ConstraintTrack[] ConstraintTracks;
        public DeformTrack[] Deforms;
        public Dictionary<string, WarpTrack> Warps;
        public LayerTrack[] LayerTracks;
        public DrawOrderKey[] DrawOrder;
        public EventKey[] Events;

        private Dictionary<string, LayerTrack> layerTrackMap;
        private Dictionary<string, DeformTrack> deformMap;

        /// <summary>The first layer track for a layer, or null.</summary>
        public LayerTrack FindLayerTrack(string layer)
        {
            if (LayerTracks == null) return null;
            if (layerTrackMap == null)
            {
                var map = new Dictionary<string, LayerTrack>(StringComparer.Ordinal);
                for (int i = 0; i < LayerTracks.Length; i++)
                {
                    if (!map.ContainsKey(LayerTracks[i].Layer)) map.Add(LayerTracks[i].Layer, LayerTracks[i]);
                }
                layerTrackMap = map;
            }
            LayerTrack found;
            return layerTrackMap.TryGetValue(layer, out found) ? found : null;
        }

        /// <summary>The first deform track for a layer, or null.</summary>
        public DeformTrack FindDeformTrack(string layer)
        {
            if (Deforms == null) return null;
            if (deformMap == null)
            {
                var map = new Dictionary<string, DeformTrack>(StringComparer.Ordinal);
                for (int i = 0; i < Deforms.Length; i++)
                {
                    if (!map.ContainsKey(Deforms[i].Layer)) map.Add(Deforms[i].Layer, Deforms[i]);
                }
                deformMap = map;
            }
            DeformTrack found;
            return deformMap.TryGetValue(layer, out found) ? found : null;
        }

        /// <summary>A shallow copy sharing every track with a different loop flag (the TS `{ ...anim, loop }`).</summary>
        public AnimationData WithLoop(bool loop)
        {
            var copy = (AnimationData)MemberwiseClone();
            copy.Loop = loop;
            return copy;
        }
    }

    public sealed class ExpressionParameter
    {
        public string Name;
        public double Min, Max, Default;
        /// <summary>A non-looping animation sampled across its full duration.</summary>
        public string Animation;
    }

    public sealed class PhysicsData
    {
        public string Name;
        public string Bone;
        public double Strength, Damping, Mix, Gravity, Wind;
        public double WindGust, WindFreq, WindPhase;
        public double Limit;
        public double Rotate = 1;
        public double Translate, Scale;
        public bool Volume;
        public double LimitTranslate, LimitScale;
    }

    public sealed class IkData
    {
        public string Name;
        public string[] Bones;
        public string Target;
        public double Mix;
        /// <summary>1 or -1.</summary>
        public int Bend = 1;
        /// <summary>fit: 'scale' (default 'bend').</summary>
        public bool FitScale;
        public bool? Stretch;
        public bool? Compress;
        public bool Uniform;
        public double? Order;
    }

    public class PathPoint
    {
        public string Bone;
        public double X, Y;
    }

    public sealed class PointData : PathPoint
    {
        public string Name;
        public double Rotation;
    }

    public sealed class TapReaction
    {
        public string[] Anims = new string[0];
        public string Next;
        public double? Fade;
    }

    public sealed class BoundingBoxData
    {
        public string Name;
        public PathPoint[] Points;
        public TapReaction Tap;
    }

    public sealed class PathData
    {
        public string Name;
        public PathPoint[] Points;
    }

    public sealed class PathConstraintData
    {
        public string Name;
        public string Path;
        public string[] Bones;
        public double Position;
        /// <summary>'length' or 'fit'.</summary>
        public string Spacing;
        public double Mix;
    }

    public sealed class ClipData
    {
        public string Name;
        public PathPoint[] Points;
        public string[] Layers;
        public bool Invert;
    }

    public sealed class TransformConstraintData
    {
        public string Name;
        public string Bone;
        public string Target;
        public double Rotate, Translate, Scale;
        public double? Order;
    }

    public sealed class FollowConstraintData
    {
        public string Name;
        public string[] Bones;
        public string Target;
        /// <summary>rotation, x, y, scaleX, scaleY, shearY.</summary>
        public double[] Offset = new double[6];
        /// <summary>rotate, x, y, scaleX, scaleY, shearY.</summary>
        public double[] Mix = new double[6];
        public bool Local;
        public bool Relative;
        public double? Order;
    }

    public sealed class WarpDeformerData
    {
        public string Name;
        /// <summary>Host bone, or null for a world-space cage.</summary>
        public string Parent;
        public string[] Layers;
        public double X, Y, Width, Height;
        public int Cols, Rows;
        public double Falloff;
        public double? Order;
    }

    /// <summary>Everything `lithe export` writes into a `.l2d.json` file.</summary>
    public sealed class RuntimeData
    {
        public const string Format = "l2d-runtime";
        public const int CurrentVersion = 2;

        public int Version;
        public string Name;
        public double Width, Height;
        public AtlasPage[] Pages = new AtlasPage[0];
        public BoneData[] Bones = new BoneData[0];
        /// <summary>Draw order, back to front.</summary>
        public RuntimeLayer[] Layers = new RuntimeLayer[0];
        public AnimationData[] Animations = new AnimationData[0];
        public ExpressionParameter[] Parameters = new ExpressionParameter[0];
        public RuntimeSkin[] Skins = new RuntimeSkin[0];
        public IkData[] Ik = new IkData[0];
        public TransformConstraintData[] Transforms = new TransformConstraintData[0];
        public FollowConstraintData[] Follows = new FollowConstraintData[0];
        public PhysicsData[] Physics = new PhysicsData[0];
        public PathData[] Paths = new PathData[0];
        public PathConstraintData[] PathConstraints = new PathConstraintData[0];
        public ClipData[] Clips = new ClipData[0];
        public PointData[] Points = new PointData[0];
        public BoundingBoxData[] BoundingBoxes = new BoundingBoxData[0];
        public EventData[] Events = new EventData[0];
        public WarpDeformerData[] Warps = new WarpDeformerData[0];

        public AnimationData FindAnimation(string name)
        {
            for (int i = 0; i < Animations.Length; i++)
            {
                if (Animations[i].Name == name) return Animations[i];
            }
            return null;
        }
    }
}

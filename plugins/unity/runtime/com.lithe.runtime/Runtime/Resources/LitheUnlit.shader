// Lithe character shader for the Universal Render Pipeline (forward and 2D renderers).
//
// Unlit, premultiplied alpha, the same arithmetic as Lithe's web renderer:
//   colour = texture (premultiplied) * tint (premultiplied)
//   normal    ONE, ONE_MINUS_SRC_ALPHA
//   additive  ONE, ONE
//   multiply  DST_COLOR, ONE_MINUS_SRC_ALPHA   (alpha: ZERO, ONE)
//   screen    ONE, ONE_MINUS_SRC_COLOR         (alpha: ONE, ONE_MINUS_SRC_ALPHA)
// The blend factors are material properties set by LitheCharacter.
//
// Clip masks use the same test as the Godot runtime's clip shaders: an even-odd crossing test of
// the fragment's rig-space position (TEXCOORD1) against up to 64 polygon points; a fragment is
// discarded when (inside == invert).
//
// The clip uniforms are deliberately outside UnityPerMaterial (arrays cannot be material
// properties), so this shader is not SRP Batcher compatible; it draws through the normal path.
Shader "Lithe/Unlit"
{
    Properties
    {
        [NoScaleOffset] _MainTex ("Atlas page", 2D) = "white" {}
        [HideInInspector] _SrcBlend ("Source colour factor", Float) = 1
        [HideInInspector] _DstBlend ("Destination colour factor", Float) = 10
        [HideInInspector] _SrcBlendA ("Source alpha factor", Float) = 1
        [HideInInspector] _DstBlendA ("Destination alpha factor", Float) = 10
        [HideInInspector] _PremultipliedTex ("Texture holds premultiplied sRGB bytes", Float) = 1
        [HideInInspector] _ClipEnabled ("Clip enabled", Float) = 0
        [HideInInspector] _ClipInvert ("Clip inverted", Float) = 0
        [HideInInspector] _ClipCount ("Clip point count", Float) = 0
    }

    SubShader
    {
        Tags
        {
            "RenderPipeline" = "UniversalPipeline"
            "Queue" = "Transparent"
            "RenderType" = "Transparent"
            "IgnoreProjector" = "True"
            "PreviewType" = "Plane"
        }

        Pass
        {
            Name "LitheUnlit"
            // No LightMode tag would also work; SRPDefaultUnlit is drawn by both URP renderers.
            Tags { "LightMode" = "SRPDefaultUnlit" }

            Blend [_SrcBlend] [_DstBlend], [_SrcBlendA] [_DstBlendA]
            Cull Off
            ZWrite Off
            ZTest LEqual

            HLSLPROGRAM
            #pragma vertex LitheVertex
            #pragma fragment LitheFragment
            #pragma target 3.5

            #include "Packages/com.unity.render-pipelines.universal/ShaderLibrary/Core.hlsl"

            TEXTURE2D(_MainTex);
            SAMPLER(sampler_MainTex);

            float _PremultipliedTex;
            float _ClipEnabled;
            float _ClipInvert;
            float _ClipCount;
            float4 _ClipLast;
            float4 _ClipPoints[64];

            struct Attributes
            {
                float4 positionOS : POSITION;
                float4 color : COLOR;
                float2 uv : TEXCOORD0;
                float2 rigPos : TEXCOORD1;
            };

            struct Varyings
            {
                float4 positionCS : SV_POSITION;
                float4 color : COLOR;
                float2 uv : TEXCOORD0;
                float2 rigPos : TEXCOORD1;
            };

            Varyings LitheVertex(Attributes input)
            {
                Varyings output;
                output.positionCS = TransformObjectToHClip(input.positionOS.xyz);
                output.color = input.color;
                output.uv = input.uv;
                output.rigPos = input.rigPos;
                return output;
            }

            // Exact sRGB decoding (IEC 61966-2-1).
            float3 LitheSrgbToLinear(float3 c)
            {
                float3 low = c / 12.92;
                float3 high = pow(max((c + 0.055) / 1.055, 0.0), 2.4);
                return lerp(high, low, step(c, 0.04045));
            }

            bool PointInClip(float2 p)
            {
                int count = (int)(_ClipCount + 0.5);
                if (count < 3)
                {
                    return false;
                }
                bool inside = false;
                float2 a = _ClipLast.xy;
                for (int i = 0; i < 64; i++)
                {
                    if (i >= count)
                    {
                        break;
                    }
                    float2 b = _ClipPoints[i].xy;
                    if ((b.y > p.y) != (a.y > p.y))
                    {
                        float xCross = a.x + (p.y - a.y) * (b.x - a.x) / (b.y - a.y);
                        if (p.x < xCross)
                        {
                            inside = !inside;
                        }
                    }
                    a = b;
                }
                return inside;
            }

            half4 LitheFragment(Varyings input) : SV_Target
            {
                if (_ClipEnabled > 0.5)
                {
                    bool inside = PointInClip(input.rigPos);
                    bool invert = _ClipInvert > 0.5;
                    if (inside == invert)
                    {
                        discard;
                    }
                }

                float4 tex = SAMPLE_TEXTURE2D(_MainTex, sampler_MainTex, input.uv);
                // The vertex colour is the layer tint: straight alpha, sRGB encoded.
                float4 tint = input.color;
                float3 rgb;
            #ifdef UNITY_COLORSPACE_GAMMA
                // Gamma projects: exactly the web renderer's arithmetic.
                rgb = _PremultipliedTex > 0.5 ? tex.rgb : tex.rgb * tex.a;
            #else
                // Linear projects: work on linear colours, premultiplied by the same alpha.
                tint.rgb = LitheSrgbToLinear(tint.rgb);
                if (_PremultipliedTex > 0.5)
                {
                    // The page was uploaded without sRGB decoding: undo the premultiply, decode, redo it.
                    float3 straight = tex.a > 0.0 ? saturate(tex.rgb / tex.a) : float3(0.0, 0.0, 0.0);
                    rgb = LitheSrgbToLinear(straight) * tex.a;
                }
                else
                {
                    rgb = tex.rgb * tex.a;
                }
            #endif
                return half4(rgb * tint.rgb * tint.a, tex.a * tint.a);
            }
            ENDHLSL
        }
    }

    Fallback Off
}

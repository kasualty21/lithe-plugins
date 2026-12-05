using Lithe;
using UnityEngine;

/// <summary>
/// Minimal Lithe demo. Put an exported character under
/// Assets/StreamingAssets/Lithe/&lt;name&gt;/&lt;name&gt;.l2d.json (with its atlas PNGs), add this
/// component to an empty GameObject in front of an orthographic camera and press Play.
///
/// Click the character to trigger its tap reactions; move the pointer to drive the gaze parameters.
/// </summary>
public sealed class LitheDemo : MonoBehaviour
{
    [Tooltip("Path of the character's .l2d.json relative to StreamingAssets.")]
    public string character = "Lithe/akane/akane.l2d.json";
    public string startAnimation = "idle";
    public string expression = "";
    public Camera viewCamera;

    private LitheCharacter lithe;

    private void Awake()
    {
        lithe = gameObject.AddComponent<LitheCharacter>();
        lithe.streamingAssetsPath = character;
        lithe.animationName = startAnimation;
        lithe.autoBlink = true;
        lithe.pivot = new Vector2(0.5f, 0.5f);
        lithe.Loaded += OnLoaded;
        lithe.AnimationFinished += name => Debug.Log("Lithe: finished " + name);
        lithe.EventFired += e => Debug.Log("Lithe: event " + e.Name + " at " + e.Time.ToString("0.00") + " s");
        lithe.Tapped += (box, anim) => Debug.Log("Lithe: tapped " + box + " -> " + anim);
    }

    private void OnLoaded()
    {
        Debug.Log("Lithe: clips " + string.Join(", ", lithe.BaseAnimationNames) + " | expressions " + string.Join(", ", lithe.ExpressionNames));
        if (!string.IsNullOrEmpty(expression)) lithe.SetLayer("face", expression, 1f, 0.25f);
        Camera cam = viewCamera != null ? viewCamera : Camera.main;
        if (cam != null && cam.orthographic)
        {
            // Fit the whole rig in view.
            cam.orthographicSize = lithe.RigSize.y / lithe.pixelsPerUnit * 0.5f;
            cam.transform.position = transform.position + new Vector3(0f, 0f, -10f);
        }
    }

    private void Update()
    {
        if (!lithe.IsLoaded) return;
        Camera cam = viewCamera != null ? viewCamera : Camera.main;
        if (cam == null) return;
        // Unity 6 templates ship with the Input System package only; older setups use the Input Manager.
        Vector2 pointer;
        bool pressed;
#if ENABLE_INPUT_SYSTEM
        var device = UnityEngine.InputSystem.Pointer.current;
        if (device == null) return;
        pointer = device.position.ReadValue();
        pressed = device.press.wasPressedThisFrame;
#elif ENABLE_LEGACY_INPUT_MANAGER
        pointer = Input.mousePosition;
        pressed = Input.GetMouseButtonDown(0);
#else
        return;
#endif
        if (pressed) lithe.Tap(cam, pointer);
        foreach (var p in lithe.Parameters)
        {
            if (p.Name == "eye_x") lithe.SetParam("eye_x", Mathf.Clamp(pointer.x / Screen.width * 2f - 1f, -1f, 1f));
            if (p.Name == "eye_y") lithe.SetParam("eye_y", Mathf.Clamp(pointer.y / Screen.height * 2f - 1f, -1f, 1f));
        }
    }
}

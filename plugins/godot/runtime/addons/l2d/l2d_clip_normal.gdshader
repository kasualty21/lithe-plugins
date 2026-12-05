shader_type canvas_item;
render_mode unshaded, blend_mix;

uniform bool clip_invert = false;
uniform int clip_count = 0;
uniform vec2 clip_last = vec2(0.0);
uniform vec2 clip_points[64];

varying vec2 rig_pos;

void vertex() {
	rig_pos = VERTEX;
}

bool point_in_clip(vec2 p) {
	if (clip_count < 3) {
		return false;
	}
	bool inside = false;
	vec2 a = clip_last;
	for (int i = 0; i < 64; i++) {
		if (i >= clip_count) {
			break;
		}
		vec2 b = clip_points[i];
		if ((b.y > p.y) != (a.y > p.y)) {
			float x_cross = a.x + (p.y - a.y) * (b.x - a.x) / (b.y - a.y);
			if (p.x < x_cross) {
				inside = !inside;
			}
		}
		a = b;
	}
	return inside;
}

void fragment() {
	bool inside = point_in_clip(rig_pos);
	if (inside == clip_invert) {
		discard;
	}
}

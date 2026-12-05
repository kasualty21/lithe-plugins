extends RefCounted

const Skeleton = preload("l2d_skeleton.gd")
const STEP := 1.0 / 60.0
const MAX_DT := 0.1
const EPSILON := 1e-9

var _constraints: Array = []
var _particles: Dictionary = {}
var _wind_time := 0.0


func initialize(sk: Skeleton, constraints: Array) -> void:
	_constraints = constraints.duplicate()
	_constraints.sort_custom(func(a, b): return sk.indices[a.bone] < sk.indices[b.bone])


func reset() -> void:
	_wind_time = 0.0
	_particles.clear()


func update(sk: Skeleton, delta: float, time: Variant = null, loop_duration: float = 0.0) -> void:
	var step := clampf(delta, 0.0, MAX_DT) if delta > 0.0 else 0.0
	var legacy_steps := maxi(1, ceili(step / STEP))
	var breeze_steps := maxi(1, ceili((step - EPSILON) / STEP))
	_wind_time = float(time) if time != null else _wind_time + step

	for constraint in _constraints:
		var bone := int(sk.indices[constraint.bone])
		sk.update_from(bone)
		var world := sk.world[bone]
		var ox := world.origin.x
		var oy := world.origin.y
		var length := float(sk.bones[bone].length)
		var tip := Vector2(world.x.x * length + ox, world.x.y * length + oy)

		if not _particles.has(bone):
			_particles[bone] = {"position": tip, "velocity": Vector2.ZERO, "target": tip}
		var particle: Dictionary = _particles[bone]
		var point: Vector2 = particle.position
		var velocity: Vector2 = particle.velocity
		var old_target: Vector2 = particle.target

		if step > 0.0:
			var strength := float(constraint.strength)
			var damping := float(constraint.damping)
			var wind := float(constraint.wind)
			var gravity := float(constraint.gravity)
			var gust := float(constraint.get("windGust", 0.0))
			var freq := float(constraint.get("windFreq", 0.0))
			var wind_phase := fmod(float(constraint.get("windPhase", 0.0)), 1.0)
			var breezy := gust > 0.0 and freq > 0.0
			var count := breeze_steps if breezy else legacy_steps
			var h := step / float(count)
			var cycles := maxi(1, roundi(freq * loop_duration)) if (breezy and loop_duration > 0.0) else 0
			for s in range(1, count + 1):
				var f := float(s) / float(count)
				var target := old_target.lerp(tip, f)
				var acc_x := strength * (target.x - point.x) - damping * velocity.x + wind
				if breezy:
					var t := _wind_time - float(count - s) * h
					var phase := (fmod(t, loop_duration) / loop_duration) * float(cycles) if cycles > 0 else t * freq
					acc_x += gust * sin(TAU * (fmod(phase, 1.0) + wind_phase))
				var acc_y := strength * (target.y - point.y) - damping * velocity.y + gravity
				velocity.x += acc_x * h
				velocity.y += acc_y * h
				point.x += velocity.x * h
				point.y += velocity.y * h

		var u := tip - world.origin
		var u_len := u.length()
		var lag := point - tip
		var mix_val := float(constraint.mix)
		var parent_idx := sk.parents[bone]
		var has_parent := parent_idx >= 0
		var pw := sk.world[parent_idx] if has_parent else Transform2D.IDENTITY

		# 1. Positional lag (origin lags its animated world position).
		var t_amt := float(constraint.get("translate", 0.0))
		if t_amt > 0.0 and mix_val > 0.0:
			var d := lag
			var lim_t := float(constraint.get("limitTranslate", 0.0))
			if lim_t > 0.0:
				var mag := d.length()
				if mag > lim_t:
					d *= lim_t / mag
			d *= t_amt * mix_val
			if has_parent:
				var det := pw.determinant()
				if absf(det) > EPSILON:
					sk.pose[bone].x += (pw.y.y * d.x - pw.y.x * d.y) / det
					sk.pose[bone].y += (-pw.x.y * d.x + pw.x.x * d.y) / det
			else:
				sk.pose[bone].x += d.x
				sk.pose[bone].y += d.y

		# 2. Angular swing (identical to the legacy solver when rotate == 1).
		var r_amt := float(constraint.get("rotate", 1.0))
		if r_amt > 0.0:
			var q := point - world.origin
			var angle := 0.0
			if q.length() > EPSILON and u_len > EPSILON:
				angle = rad_to_deg(atan2(u.cross(q), u.dot(q)))
				var limit := float(constraint.limit)
				if limit > 0.0:
					angle = clampf(angle, -limit, limit)
				angle *= mix_val if r_amt == 1.0 else r_amt * mix_val
			if has_parent and pw.determinant() < 0.0:
				angle = -angle
			sk.pose[bone].rotation += angle

		# 3. Axial squash & stretch (optional volume preservation on cross axis).
		var s_amt := float(constraint.get("scale", 0.0))
		if s_amt > 0.0 and mix_val > 0.0 and u_len > EPSILON:
			var along := lag.dot(u) / (u_len * u_len)
			var lim_s := float(constraint.get("limitScale", 0.0))
			if lim_s > 0.0:
				along = clampf(along, -lim_s, lim_s)
			var factor := maxf(0.1, 1.0 + along * s_amt * mix_val)
			sk.pose[bone].scaleX *= factor
			if bool(constraint.get("volume", false)):
				sk.pose[bone].scaleY /= factor

		sk.update_from(bone)
		particle.position = point
		particle.velocity = velocity
		particle.target = tip

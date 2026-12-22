import { AnimationClip, AnimationMixer, LoopOnce, LoopRepeat, PropertyBinding, Quaternion, Vector3, } from 'three';
import { avatarScene } from './avatar-target.js';
import { clipInfo } from './clips.js';
import { boneKey } from './names.js';
import { BodyBounds } from './skin-bounds.js';
import { copyTrack, isGltfCubicSpline } from './tracks.js';
/**
 * Throws when `clip` is not a clip, before three or a WeakMap does with a
 * message that says nothing about it. In plain JavaScript that is mostly a
 * mistyped clip name (`ClipSet.get` and `clipFor` return undefined) or the
 * name itself. Looks at the shape and not at the class, so a clip from a
 * second copy of three still plays.
 */
function assertClip(clip) {
    if (Array.isArray(clip?.tracks))
        return;
    if (typeof clip === 'string') {
        throw new TypeError(`rocketbox-threejs: expected an AnimationClip, got the string "${clip}". Pass the clip itself, not its name: ` +
            'get it with clipFor(name, avatar) of a ClipSet; ClipSet.names lists the names it has.');
    }
    const got = clip === null ? 'null' : typeof clip === 'object' ? 'an object without tracks' : typeof clip;
    throw new TypeError(`rocketbox-threejs: expected an AnimationClip, got ${got}. ClipSet.get and ClipSet.clipFor return undefined ` +
        'for a name the set does not have: check the spelling against ClipSet.names.');
}
/**
 * Bound clips shared between animators: per source clip, by a key that spells
 * out every rewritten track (its new name, or why it was dropped, and the "up"
 * an in-place root track was held along). Two animators whose avatars name
 * their bones alike get one bound clip, so its track objects exist once per
 * rig kind and not once per avatar. Gone with the source clip, which may live
 * long (a shared ClipSet), so the entries per clip are capped and a binding
 * that names a bone by its uuid is never shared.
 */
const sharedBindings = new WeakMap();
/** At most this many rig kinds share bound clips of one source clip; more bind for themselves. */
const MAX_SHARED = 32;
/** For the tests: how many bound clips of a source clip are shared. @internal */
export function sharedBindingCount(clip) {
    return sharedBindings.get(clip)?.size ?? 0;
}
/** "Up" rounded, so float noise in the rest pose does not split shared bound clips. */
const UP_STEP = 1e9;
/** Source clips `play` has warned about, so a crowd warns once per clip. */
const warnedClips = new WeakSet();
/** How many dropped track names an unmatched-clip warning lists. */
const WARN_NAMES = 3;
/** The share of the pose (action weight) under which a fading run is not seen. */
const FAINT = 0.05;
/** The name a track uses for this node: its own, or its uuid when the name holds characters track paths reserve. */
function trackNodeName(node) {
    return /[[\].:/]/.test(node.name) ? node.uuid : node.name;
}
/**
 * Plays shared clips on one avatar, matched by bone name (Biped "Bip01 …"
 * names, with or without GLTFLoader's underscores), with crossfades. Call
 * `update(delta)` every frame.
 *
 * Tracks for bones the rig lacks are dropped, so one clip plays on every rig:
 * the 80-bone one, and those without face bones (53 or 64 bones).
 */
export class AvatarAnimator {
    mixer;
    root;
    options;
    /** The meshes' bounding spheres, kept around the pelvis; null when `bounds` is false or the target has no bones. */
    bounds;
    /** Bones (and the root node) by `boneKey`. */
    nodes = new Map();
    /** Nodes whose position tracks carry the travel: the root node and the top bone(s). */
    motionNodes = new Set();
    /** Each motion node's "up", in its parent's space, captured at rest in the constructor. */
    restUp = new Map();
    /** What this animator bound, by source clip; `release` lets go of an entry. */
    bound = new Map();
    /**
     * A bound clip and its copies (the same tracks under another clip object).
     * The mixer keeps one action per clip, and an action cannot fade into its
     * own first frame: a restart plays a copy and fades the old run out.
     */
    copies = new Map();
    /**
     * Runs that fade out under a new run of the same clip. `update` holds one
     * where it is before it would end or wrap, so the mixer's `finished` and
     * `loop` events come from the new run only.
     */
    superseded = new Set();
    /** Weight ramps run by `update`: crossfades and fade-outs. */
    ramps = new Map();
    active = null;
    constructor(target, options = {}) {
        this.root = avatarScene(target);
        this.mixer = new AnimationMixer(this.root);
        this.options = {
            inPlace: options.inPlace ?? false,
            fade: options.fade ?? 0.3,
            rootPositionOnly: options.rootPositionOnly ?? true,
            warnUnmatched: options.warnUnmatched ?? true,
        };
        this.root.traverse((object) => {
            if (!object.isBone)
                return;
            const key = boneKey(object.name);
            if (!this.nodes.has(key))
                this.nodes.set(key, object);
            // the top bone: Bip01, or Bip01 Pelvis when the converter made Bip01 the armature
            if (!object.parent?.isBone)
                this.motionNodes.add(object);
        });
        const rootKey = boneKey(options.rootBone ?? 'Bip01');
        let rootNode = this.nodes.get(rootKey);
        if (!rootNode) {
            this.root.traverse((object) => {
                if (!rootNode && object !== this.root && boneKey(object.name) === rootKey)
                    rootNode = object;
            });
            if (rootNode)
                this.nodes.set(rootKey, rootNode);
        }
        if (rootNode)
            this.motionNodes.add(rootNode);
        // "Up" for in-place travel: the avatar's up axis in each motion node's
        // parent space, from the pose the avatar is in now (its rest pose when
        // the animator is made on a freshly loaded avatar). Never read again
        // later, so a clip that turns the armature does not change it. Built
        // from the local rotations below the root, so where the avatar stands
        // and how it is turned do not change it, and rounded, so clones share
        // their in-place bound clips.
        this.root.updateWorldMatrix(true, true);
        for (const node of this.motionNodes) {
            // the parent's orientation relative to the avatar root
            const relative = new Quaternion();
            if (node === this.root)
                relative.copy(node.quaternion).invert();
            else
                for (let at = node.parent; at && at !== this.root; at = at.parent)
                    relative.premultiply(at.quaternion);
            // inverted: avatar up -> parent space
            const up = new Vector3(0, 1, 0).applyQuaternion(relative.invert()).normalize();
            up.set(...up.toArray().map((v) => Math.round(v * UP_STEP) / UP_STEP + 0));
            this.restUp.set(node, up);
        }
        // The bone the bounds follow: the pelvis, or the top bone of a rig without one.
        const anchor = this.nodes.get(boneKey('Bip01 Pelvis')) ?? [...this.motionNodes].find((node) => node.isBone);
        this.bounds = options.bounds !== false && anchor ? new BodyBounds(this.root, anchor) : null;
    }
    /** The action playing now (or fading in), if any. */
    get current() {
        return this.active;
    }
    /**
     * The clip rewritten for this avatar: track names point at its bones,
     * tracks for bones it lacks are dropped, position tracks are kept only on
     * the root nodes (see `rootPositionOnly`), and with `inPlace` their
     * horizontal travel is held at the first frame (vertical bob kept).
     * Cached per clip, and shared with every animator whose avatar would get
     * the same tracks (clones, and avatars that name their bones alike):
     * treat it as read-only. Throws when it is not given a clip.
     */
    bind(clip, inPlace = this.options.inPlace) {
        return this.bindReport(clip, inPlace).clip;
    }
    /**
     * What `bind` makes of a clip, with the source track names it kept and
     * dropped, and `unmatched` when it matches no bone of this avatar (the
     * clip plays as nothing). Binds the clip as `bind` does; never warns.
     */
    bindReport(clip, inPlace = this.options.inPlace) {
        assertClip(clip);
        let entry = this.bound.get(clip);
        if (!entry)
            this.bound.set(clip, (entry = {}));
        const slot = inPlace ? 'inPlace' : 'normal';
        return (entry[slot] ??= this.bindShared(clip, inPlace));
    }
    /**
     * Lets go of a clip this animator has played or bound: its bound clips,
     * its restart copies and the mixer's actions and bindings for them, so
     * `mixer.stats.actions.total` goes down. Give the clip passed to `play` or
     * `bind`, the bound clip, or the clip of an action `play` returned. A clip that holds part of the pose now
     * (playing, fading, or holding its last frame) is not released: `stop` it
     * first. True when something was released. Playing the clip again later
     * binds it again (from the shared bound clip, so that costs little).
     */
    release(clip) {
        let source = this.bound.has(clip) ? clip : undefined;
        if (!source) {
            // a bound clip, or a restart copy of one
            let bound = clip;
            for (const [key, list] of this.copies)
                if (list.includes(clip))
                    bound = key;
            for (const [key, entry] of this.bound) {
                if (entry.normal?.clip === bound || entry.inPlace?.clip === bound)
                    source = key;
            }
        }
        const entry = source && this.bound.get(source);
        if (!source || !entry)
            return false;
        const clips = this.clipsOf(entry);
        if (clips.some((c) => this.holdsPose(c)))
            return false;
        for (const c of clips)
            this.mixer.uncacheClip(c);
        if (entry.normal)
            this.copies.delete(entry.normal.clip);
        if (entry.inPlace)
            this.copies.delete(entry.inPlace.clip);
        this.bound.delete(source);
        return true;
    }
    /**
     * Releases every clip that holds no part of the pose now (see `release`),
     * for an avatar that has gone through many clips. Returns how many it
     * released.
     */
    releaseIdle() {
        let released = 0;
        for (const source of [...this.bound.keys()])
            if (this.release(source))
                released++;
        return released;
    }
    /**
     * Plays a clip, crossfading from what plays now. A crossfade that
     * interrupts another starts from the weights each action has at that
     * moment, so nothing snaps; a clip that is still fading out is taken back
     * where it is, without starting over. Playing the clip that is already
     * playing changes nothing (not even `loop` or `timeScale`) unless
     * `restart` is set.
     *
     * A restart, and playing a play-once clip again after it has finished,
     * crossfade too: from the pose the clip is in to its first frame. The new
     * run is a second action on the same clip, so the action returned (and
     * `current`) is not always the one an earlier `play` of this clip gave.
     */
    play(clip, options = {}) {
        const fade = Math.max(0, options.fade ?? this.options.fade);
        const report = this.bindReport(clip, options.inPlace ?? this.options.inPlace);
        if (report.unmatched && this.options.warnUnmatched)
            warnUnmatched(clip, report, this.nodes);
        const bound = report.clip;
        const action = this.actionFor(bound, fade > 0, options.restart === true);
        const previous = this.active;
        if (previous === action && action.isRunning() && !options.restart)
            return action;
        const loop = options.loop ?? clipInfo(clip)?.loop ?? true;
        action.setLoop(loop ? LoopRepeat : LoopOnce, Infinity);
        action.clampWhenFinished = !loop;
        action.timeScale = options.timeScale ?? 1;
        // Taken back while fading out: keep its time and weight.
        const takeBack = !options.restart && this.ramps.has(action) && action.isRunning();
        const others = [];
        for (const other of [...this.playing()]) {
            if (other === action)
                continue;
            // started in this very frame and never shown: nothing to fade from
            if (other.getEffectiveWeight() <= 0)
                this.halt(other);
            else
                others.push(other);
        }
        this.superseded.delete(action);
        if (!takeBack) {
            action.reset();
            action.setEffectiveWeight(fade > 0 && others.length ? 0 : 1);
            action.play();
            // the runs of this clip that fade out under the new one
            for (const other of others)
                if (this.copies.get(bound)?.includes(other.getClip()))
                    this.superseded.add(other);
        }
        if (fade > 0) {
            this.rampTo(action, 1, fade);
            for (const other of others)
                this.rampTo(other, 0, fade);
        }
        else {
            this.ramps.delete(action);
            action.setEffectiveWeight(1);
            for (const other of others)
                this.halt(other);
        }
        this.active = action;
        return action;
    }
    /** Fades the current clip out (or stops it at once with 0). */
    stop(fade = this.options.fade) {
        const action = this.active;
        this.active = null;
        if (!action)
            return;
        if (fade > 0)
            this.rampTo(action, 0, fade);
        else
            this.halt(action);
    }
    /**
     * Advances the animation; call once per frame with seconds since the last.
     * Runs the crossfades too, stops an action once it has faded out, and
     * moves the meshes' bounding spheres to where the pelvis is now (see the
     * `bounds` option). Fade durations use the magnitude of `mixer.timeScale`:
     * zero pauses a fade, at half speed a fade takes twice as long, and reverse
     * playback still fades toward the target weight.
     */
    update(delta) {
        for (const action of this.superseded) {
            const next = action.time + delta * action.getEffectiveTimeScale() * this.mixer.timeScale;
            if (next >= action.getClip().duration || next < 0)
                action.paused = true;
        }
        const fadeDelta = delta * Math.abs(this.mixer.timeScale);
        for (const [action, ramp] of this.ramps) {
            ramp.elapsed += fadeDelta;
            const t = ramp.duration > 0 ? Math.min(1, ramp.elapsed / ramp.duration) : 1;
            action.setEffectiveWeight(ramp.from + (ramp.to - ramp.from) * t);
            if (t < 1)
                continue;
            this.ramps.delete(action);
            if (ramp.to === 0)
                this.halt(action);
        }
        this.mixer.update(delta);
        this.bounds?.update();
    }
    /**
     * Stops everything and frees the mixer's cached bindings. The avatar itself
     * is untouched, but for its bounding spheres: three computes them again
     * when it next draws the avatar.
     */
    dispose() {
        this.bounds?.dispose();
        this.ramps.clear();
        this.mixer.stopAllAction();
        this.mixer.uncacheRoot(this.root);
        this.active = null;
        this.superseded.clear();
        this.bound.clear();
        this.copies.clear();
    }
    /**
     * Rewrites a clip for this avatar, or finds the same rewrite another
     * animator made. The key is built from the plan, before any track is made.
     */
    bindShared(clip, inPlace) {
        const steps = [];
        const kept = [];
        const missing = [];
        const positionsDropped = [];
        const key = [];
        // bones, and face shapes on a mesh: what makes a clip play on this avatar
        let matched = 0;
        // a bone named by its uuid: the binding fits this avatar only, and is not shared
        let own = false;
        for (const track of clip.tracks) {
            const parsed = PropertyBinding.parseTrackName(track.name);
            // `.morphTargetInfluences[…]` and the like have no node name: they target the root as they are.
            const nodeName = parsed.nodeName ?? '';
            if (nodeName === '') {
                steps.push({ track, name: track.name, bone: null, hold: false });
                kept.push(track.name);
                key.push(track.name);
                continue;
            }
            const bone = this.nodes.get(boneKey(nodeName));
            if (!bone) {
                // Not a bone: keep it only when something of that name exists (a face-shape track on a mesh).
                if (this.root.getObjectByName(nodeName)) {
                    if (parsed.propertyName === 'morphTargetInfluences')
                        matched++;
                    steps.push({ track, name: track.name, bone: null, hold: false });
                    kept.push(track.name);
                    key.push(track.name);
                }
                else {
                    missing.push(track.name);
                    key.push('\0m');
                }
                continue;
            }
            matched++;
            own ||= trackNodeName(bone) !== bone.name;
            const isRoot = this.motionNodes.has(bone);
            if (parsed.propertyName === 'position' && !isRoot && this.options.rootPositionOnly) {
                positionsDropped.push(track.name);
                key.push('\0p');
                continue;
            }
            const index = parsed.propertyIndex === undefined ? '' : `[${parsed.propertyIndex}]`;
            const name = `${trackNodeName(bone)}.${parsed.propertyName}${index}`;
            const hold = inPlace && isRoot && parsed.propertyName === 'position';
            steps.push({ track, name, bone, hold });
            kept.push(track.name);
            const up = hold ? this.restUp.get(bone) : undefined;
            key.push(up ? `${name}\0${up.x},${up.y},${up.z}` : name);
        }
        let shared = sharedBindings.get(clip);
        if (!shared)
            sharedBindings.set(clip, (shared = new Map()));
        const id = key.join('\n');
        const existing = shared.get(id);
        if (existing)
            return existing;
        const tracks = steps.map(({ track, name, bone, hold }) => {
            if (!hold || !bone)
                return copyTrack(track, name);
            // The only rewrite: this track gets its own copy of the values.
            const copy = copyTrack(track, name, track.values.slice());
            this.holdHorizontal(copy, bone);
            return copy;
        });
        const out = new AnimationClip(clip.name, clip.duration, tracks, clip.blendMode);
        out.userData = { ...clip.userData };
        const report = {
            clip: out,
            kept: Object.freeze(kept),
            missing: Object.freeze(missing),
            positionsDropped: Object.freeze(positionsDropped),
            unmatched: matched === 0 && missing.length > 0,
        };
        if (!own && shared.size < MAX_SHARED)
            shared.set(id, report);
        return report;
    }
    /** A bound entry's clips: both bindings and their restart copies. */
    clipsOf(entry) {
        const clips = [];
        for (const report of [entry.normal, entry.inPlace]) {
            if (report)
                clips.push(...(this.copies.get(report.clip) ?? [report.clip]));
        }
        return clips;
    }
    /** Whether this clip's action holds part of the pose now, or is about to. */
    holdsPose(clip) {
        const action = this.mixer.existingAction(clip);
        if (!action)
            return false;
        if (action === this.active || this.ramps.has(action))
            return true;
        return action.isScheduled() && action.enabled && action.getEffectiveWeight() > 0;
    }
    /**
     * The action `play` uses for a bound clip. Without `restart`, the run that
     * is going on: the current action, or one that is fading out (it is taken
     * back). Otherwise an action that can start from the first frame. With a
     * fade that must be one that holds no part of the pose now, so the runs
     * that do can fade out under it: the clip's own action when it is free,
     * else a copy of the clip (made once, then reused).
     */
    actionFor(bound, fading, restart) {
        let copies = this.copies.get(bound);
        if (!copies)
            this.copies.set(bound, (copies = [bound]));
        const busy = new Set(this.playing());
        if (!restart) {
            let running = null;
            for (const action of busy) {
                if (!copies.includes(action.getClip()) || !action.isRunning())
                    continue;
                if (action === this.active)
                    return action;
                // fading out: the run that holds most of the pose is taken back
                if (this.ramps.has(action) && (!running || action.getEffectiveWeight() > running.getEffectiveWeight())) {
                    running = action;
                }
            }
            if (running)
                return running;
        }
        if (!fading)
            return this.mixer.clipAction(bound);
        let faintest = null;
        let heaviest = null;
        for (const copy of copies) {
            const action = this.mixer.clipAction(copy);
            if (!busy.has(action))
                return action;
            if (!faintest || action.getEffectiveWeight() < faintest.getEffectiveWeight())
                faintest = action;
        }
        // Every copy still holds part of the pose (restarts faster than the fade).
        // A run that holds next to nothing hands its share to the heaviest run and
        // starts over, so the copies stay a handful and the weights still sum to 1.
        if (faintest && faintest.getEffectiveWeight() <= FAINT) {
            for (const action of busy) {
                if (action !== faintest && (!heaviest || action.getEffectiveWeight() > heaviest.getEffectiveWeight())) {
                    heaviest = action;
                }
            }
            if (heaviest) {
                // `play` ramps every run again from the weight it has now
                heaviest.setEffectiveWeight(heaviest.getEffectiveWeight() + faintest.getEffectiveWeight());
                this.halt(faintest);
                return faintest;
            }
        }
        const copy = new AnimationClip(bound.name, bound.duration, bound.tracks, bound.blendMode);
        copy.userData = { ...bound.userData };
        copies.push(copy);
        return this.mixer.clipAction(copy);
    }
    /**
     * Actions that hold part of the pose now, or are about to: one that has
     * just been started fades in from weight 0, and counts.
     */
    *playing() {
        const seen = new Set();
        if (this.active)
            seen.add(this.active);
        for (const action of this.ramps.keys())
            seen.add(action);
        for (const action of seen) {
            if (action.isScheduled() && (action.getEffectiveWeight() > 0 || this.ramps.has(action)))
                yield action;
        }
    }
    rampTo(action, to, duration) {
        action.stopFading();
        this.ramps.set(action, { from: action.getEffectiveWeight(), to, duration, elapsed: 0 });
    }
    halt(action) {
        this.ramps.delete(action);
        this.superseded.delete(action);
        action.setEffectiveWeight(0);
        action.stop();
    }
    /**
     * Holds the horizontal part of a root position track at its first value.
     * "Up" is the avatar's up axis expressed in the root bone's parent space at
     * rest, so a Biped rig under a rotated armature (Z up in Max) still works.
     */
    holdHorizontal(track, bone) {
        const values = track.values;
        if (values.length < 3)
            return;
        const up = this.restUp.get(bone) ?? new Vector3(0, 1, 0);
        const cubic = isGltfCubicSpline(track);
        const firstValue = cubic ? 3 : 0;
        const x0 = values[firstValue] ?? 0;
        const y0 = values[firstValue + 1] ?? 0;
        const z0 = values[firstValue + 2] ?? 0;
        for (let i = 0; i + 2 < values.length; i += 3) {
            // Cubic tangents are deltas, not positions: project them without an offset.
            const tangent = cubic && i % 9 !== 3;
            const x = tangent ? 0 : x0;
            const y = tangent ? 0 : y0;
            const z = tangent ? 0 : z0;
            const dx = (values[i] ?? 0) - x;
            const dy = (values[i + 1] ?? 0) - y;
            const dz = (values[i + 2] ?? 0) - z;
            const rise = dx * up.x + dy * up.y + dz * up.z;
            values[i] = x + rise * up.x;
            values[i + 1] = y + rise * up.y;
            values[i + 2] = z + rise * up.z;
        }
    }
}
/**
 * Says once per clip that it matched no bone of the avatar, and why: the
 * first few track names next to a bone name of this rig, so a clip from
 * another rig (`mixamorig:Hips`) is told apart at a glance.
 */
function warnUnmatched(clip, report, nodes) {
    if (warnedClips.has(clip))
        return;
    warnedClips.add(clip);
    const { missing } = report;
    const more = missing.length > WARN_NAMES ? ` (+${missing.length - WARN_NAMES})` : '';
    const bone = nodes.get(boneKey('Bip01 Pelvis'))?.name ?? nodes.values().next().value?.name ?? '';
    console.warn(`rocketbox-threejs: clip "${clip.name}" matches no bone and plays as nothing. It names ` +
        `${missing.slice(0, WARN_NAMES).join(', ')}${more}; the avatar has bones like "${bone}". ` +
        'See bindReport(clip); warnUnmatched: false silences this.');
}
//# sourceMappingURL=animator.js.map
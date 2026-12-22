import { AnimationClip, Matrix4, PropertyBinding, Quaternion, Vector3 } from 'three';
import { loadGltf, peekDefaultAvatarLoader, resolveLoader, untilAborted } from './avatar.js';
import { avatarScene } from './avatar-target.js';
import { boneKey } from './names.js';
import { joinAssetUrl } from './asset-url.js';
import { copyTrack } from './tracks.js';
const PELVIS = boneKey('Bip01 Pelvis');
const FOOT = boneKey('Bip01 L Foot');
const TOE = boneKey('Bip01 L Toe0');
/** The clip set URL, with the file name before any query string or fragment. */
export function clipSetUrl(skeleton, base = './animations/') {
    const baseUrl = typeof base === 'string' ? base : (base.baseUrl ?? './animations/');
    return joinAssetUrl(baseUrl, `rocketbox-anims-${skeleton}.glb`);
}
/** A clip's `userData`; three before r180 has none on `AnimationClip`. */
function userDataOf(clip) {
    return clip.userData ?? {};
}
/** A stored root pose, checked and copied; null unless it is three finite numbers and a finite yaw. */
function readRootPose(value) {
    if (!value || typeof value !== 'object')
        return null;
    const { position, yaw } = value;
    if (!Array.isArray(position) || position.length !== 3)
        return null;
    const [x, y, z] = position;
    if (![x, y, z, yaw].every((v) => typeof v === 'number' && Number.isFinite(v)))
        return null;
    return { position: [x, y, z], yaw: yaw };
}
/** The info the build stored on a clip, or null for a clip from elsewhere. */
export function clipInfo(clip) {
    const data = userDataOf(clip);
    if (typeof data.category !== 'string')
        return null;
    const rootMotion = data.rootMotion === 'xy' || data.rootMotion === 'xyz' ? data.rootMotion : 'none';
    return {
        category: data.category,
        loop: data.loop !== false,
        rootMotion,
        speed: typeof data.speed === 'number' ? data.speed : null,
        source: typeof data.source === 'string' ? data.source : '',
        start: readRootPose(data.start),
        end: rootMotion === 'none' ? null : readRootPose(data.end),
    };
}
/** Turns (x, z) about +Y by `yaw`, as `Object3D.rotation.y` does. */
function turned(x, z, yaw) {
    const c = Math.cos(yaw);
    const s = Math.sin(yaw);
    return [c * x + s * z, -s * x + c * z];
}
/** An angle in (-π, π]. */
function wrapAngle(a) {
    const w = a - 2 * Math.PI * Math.floor((a + Math.PI) / (2 * Math.PI));
    return w === -Math.PI ? Math.PI : w;
}
/**
 * The pelvis pose a helper needs: the start, or the end (the start for an
 * in-place clip, which ends where it starts). Throws without it.
 */
function poseOf(clip, which, caller) {
    const info = clipInfo(clip);
    const pose = which === 'end' && info?.rootMotion !== 'none' ? info?.end : info?.start;
    if (pose)
        return pose;
    const why = !info
        ? 'it is not from a rocketbox-threejs clip set'
        : info.start || info.end
            ? `its ${which} pose is missing or malformed`
            : 'its clip file is older than rocketbox-threejs 0.2.0';
    throw new Error(`rocketbox-threejs: ${caller}: "${clip.name}" does not say where the pelvis is (${why}).`);
}
/**
 * Where to stand an avatar, and facing which way, so that playing `clip`
 * (not in place) ends with its pelvis at `target.position` and the avatar
 * facing `target.yaw`: the seat and its facing for `sit_down_chair` or
 * `sit_down_table`. Pass the clip `clipFor` fitted to the avatar, so the
 * travel is the body's own. The returned height is the target's less the
 * clip's pelvis height at the end; keep your floor's height instead when
 * the seat is not where the clip puts the hips. An in-place clip ends where
 * it starts. Throws for a clip that does not know where its pelvis ends.
 */
export function startForEnd(clip, target) {
    const end = poseOf(clip, 'end', 'startForEnd');
    const yaw = wrapAngle(target.yaw - end.yaw);
    const [x, z] = turned(end.position[0], end.position[2], yaw);
    return {
        position: new Vector3(target.position.x - x, target.position.y - end.position[1], target.position.z - z),
        yaw,
    };
}
/**
 * Where an avatar that stood at `placement` and played `done` to its end
 * must stand for `next`, so the pelvis carries on from where `done` left it:
 * the travel and the turn are moved onto the object. Call it when you switch
 * clips: `sit_down_chair` to `sit_chair_idle` to `stand_up_chair`, or a turn
 * to a walk. The height stays the placement's. Throws when either clip does
 * not know where its pelvis is.
 */
export function placementAfter(done, placement, next) {
    const end = poseOf(done, 'end', 'placementAfter');
    const from = poseOf(next, 'start', 'placementAfter');
    const yaw = wrapAngle(placement.yaw + end.yaw - from.yaw);
    const [ex, ez] = turned(end.position[0], end.position[2], placement.yaw);
    const [sx, sz] = turned(from.position[0], from.position[2], yaw);
    return {
        position: new Vector3(placement.position.x + ex - sx, placement.position.y, placement.position.z + ez - sz),
        yaw,
    };
}
const UP = new Vector3(0, 1, 0);
/** Measures from the pelvis's rest orientation and the foot and toe in the pelvis's frame. */
function measure(pelvisRotation, footInPelvis, toeInPelvis) {
    const up = UP.clone().applyQuaternion(pelvisRotation.clone().invert());
    return { legLength: footInPelvis.length(), hipHeight: -toeInPelvis.dot(up) };
}
/**
 * The avatar's rest measures, read from the skin, so they do not change while
 * it is animated. Each is taken from two bones' inverse bind matrices
 * combined, which cancels whatever mesh-space transform they share (the
 * build's quantization folds a scale and offset into them). Null without
 * `Bip01 Pelvis`, `Bip01 L Foot` and `Bip01 L Toe0`.
 */
export function restMeasures(target) {
    const root = avatarScene(target);
    let found = null;
    root.traverse((object) => {
        if (found)
            return;
        const skeleton = object.isSkinnedMesh ? object.skeleton : null;
        if (!skeleton)
            return;
        const inverse = (key) => skeleton.boneInverses[skeleton.bones.findIndex((b) => boneKey(b.name) === key)];
        const pelvis = inverse(PELVIS);
        const foot = inverse(FOOT);
        const toe = inverse(TOE);
        if (!pelvis || !foot || !toe)
            return;
        // pelvis · bone⁻¹: the bone in the pelvis's frame, free of the shared mesh-space part
        const inPelvis = (bone) => new Vector3().setFromMatrixPosition(new Matrix4().copy(pelvis).multiply(new Matrix4().copy(bone).invert()));
        // the rotation of the pelvis's bind matrix survives a uniform scale and an offset
        const rotation = new Quaternion();
        new Matrix4().copy(pelvis).invert().decompose(new Vector3(), rotation, new Vector3());
        found = measure(rotation, inPelvis(foot), inPelvis(toe));
    });
    return found;
}
/** The rest measures of a rig's nodes as loaded (the clip file's own rig). */
function nodeMeasures(root) {
    const nodes = new Map();
    root.traverse((o) => {
        const key = boneKey(o.name);
        if (!nodes.has(key))
            nodes.set(key, o);
    });
    const pelvis = nodes.get(PELVIS);
    const foot = nodes.get(FOOT);
    const toe = nodes.get(TOE);
    if (!pelvis || !foot || !toe)
        return null;
    root.updateWorldMatrix(true, true);
    const inPelvis = (o) => pelvis.worldToLocal(o.getWorldPosition(new Vector3()));
    return measure(pelvis.getWorldQuaternion(new Quaternion()), inPelvis(foot), inPelvis(toe));
}
/**
 * Leg lengths of the two rigs the clips were made on (Female_Adult_01 and
 * Male_Adult_01 in the build), in metres; see `restMeasures`.
 */
export const CLIP_RIG_LEG_LENGTHS = { female: 0.8344, male: 0.8023 };
/**
 * The clip set made on this avatar's own skeleton, or null when it matches
 * neither (children, for example: then choose by gender and let `clipFor`
 * scale the pelvis). A few women use the male skeleton (Police_Female_01,
 * for one); the male set fits them exactly.
 */
export function clipSkeletonFor(avatar) {
    const legs = restMeasures(avatar)?.legLength;
    if (!legs)
        return null;
    for (const skeleton of ['female', 'male']) {
        if (Math.abs(legs / CLIP_RIG_LEG_LENGTHS[skeleton] - 1) < 0.005)
            return skeleton;
    }
    return null;
}
/**
 * A clip with the pelvis translation scaled by `scale`, so the hips ride at
 * the right height and the steps cover the right ground on a body of another
 * size; the speed and the pelvis's `start` and `end` in its info with it. Only the pelvis position track is new (its key times still shared);
 * every other track is the source's own object, so fitting a clip to a body
 * copies no rotation keys. Returns the clip itself when `scale` is 1.
 */
export function scaleRootMotion(clip, scale) {
    if (Math.abs(scale - 1) < 1e-6)
        return clip;
    const tracks = clip.tracks.map((track) => {
        const parsed = PropertyBinding.parseTrackName(track.name);
        if (parsed.propertyName !== 'position' || boneKey(parsed.nodeName) !== PELVIS)
            return track;
        return copyTrack(track, track.name, track.values.map((v) => v * scale));
    });
    const copy = new AnimationClip(clip.name, clip.duration, tracks, clip.blendMode);
    const data = { ...userDataOf(clip) };
    if (typeof data['speed'] === 'number')
        data['speed'] *= scale;
    for (const key of ['start', 'end']) {
        const pose = readRootPose(data[key]);
        if (pose)
            data[key] = { position: pose.position.map((v) => v * scale), yaw: pose.yaw };
    }
    copy.userData = data;
    return copy;
}
/** The clips of one skeleton, loaded from a `rocketbox-anims-*.glb`. */
export class ClipSet {
    /** `female` or `male`, as the build wrote it (null for a file from elsewhere). */
    skeleton;
    /** Rest pelvis height of the rig the clips were transferred onto, in metres. */
    restPelvisHeight;
    /** That rig's rest measures (see `restMeasures`); null when the file has no such bones. */
    rest;
    /** The clips by name (`idle`, `walk`, `sit_down_chair`, …). */
    clips;
    fitted = new Map();
    constructor(clips, restPelvisHeight, rest, skeleton = null) {
        this.clips = new Map(clips.map((c) => [c.name, c]));
        this.restPelvisHeight = restPelvisHeight;
        this.rest = rest;
        this.skeleton = skeleton;
    }
    /** Clip names in file order. */
    get names() {
        return [...this.clips.keys()];
    }
    /** A clip as stored, or undefined. */
    get(name) {
        return this.clips.get(name);
    }
    /** The info stored with a clip, or null. */
    info(name) {
        const clip = this.clips.get(name);
        return clip ? clipInfo(clip) : null;
    }
    /**
     * How much the pelvis track must be scaled for this avatar: its hip height
     * (pelvis above the toes) over the clips' rig's, so the feet meet the
     * ground as they did on the rig. 1 when either is unknown.
     */
    scaleFor(avatar) {
        const hips = restMeasures(avatar)?.hipHeight;
        const own = this.rest?.hipHeight;
        if (!hips || !own)
            return 1;
        const scale = hips / own;
        // the same skeleton within half a percent plays as stored
        return Math.abs(scale - 1) < 0.005 ? 1 : scale;
    }
    /**
     * The clip fitted to an avatar: the pelvis translation scaled to its body
     * (see `scaleFor`), so a child's hips are not lifted to an adult's height.
     * Cached per clip and scale, so `AvatarAnimator`'s own cache keeps working.
     */
    clipFor(name, avatar) {
        const clip = this.clips.get(name);
        if (!clip)
            return undefined;
        const scale = this.scaleFor(avatar);
        if (scale === 1)
            return clip;
        const key = `${name}@${scale.toFixed(4)}`;
        let fitted = this.fitted.get(key);
        if (!fitted)
            this.fitted.set(key, (fitted = scaleRootMotion(clip, scale)));
        return fitted;
    }
}
/**
 * Three before r180 does not copy an animation's glTF extras to the clip:
 * they are taken from the file's JSON for every clip that has no info yet.
 * A clip is matched by the name GLTFLoader gave it (the animation's own, or
 * `animation_<index>`): the one at the clip's own place when its name
 * agrees, else the first of that name, so a list the caller filtered or
 * reordered never gets another clip's info.
 */
function restoreClipExtras(gltf) {
    const stored = gltf.parser?.json?.animations;
    if (!stored)
        return;
    const nameAt = (index) => stored[index]?.name ?? `animation_${index}`;
    gltf.animations.forEach((clip, place) => {
        const index = nameAt(place) === clip.name ? place : stored.findIndex((_, i) => nameAt(i) === clip.name);
        const extras = stored[index]?.extras;
        if (!extras || typeof extras !== 'object' || clipInfo(clip))
            return;
        clip.userData = { ...extras, ...userDataOf(clip) };
    });
}
/**
 * A ClipSet from a loaded GLTF (`rocketbox-anims-*.glb`). Pass the whole
 * object GLTFLoader gives: on three before r180 the clips' info is read from
 * its `parser.json`.
 */
export function clipSetFromGltf(gltf) {
    restoreClipExtras(gltf);
    const extras = gltf.scene.userData.rocketbox;
    let height = typeof extras?.restPelvisHeight === 'number' ? extras.restPelvisHeight : null;
    if (height === null) {
        // no extras: the file's own rig tells
        let pelvis;
        gltf.scene.traverse((o) => {
            if (!pelvis && boneKey(o.name) === PELVIS)
                pelvis = o;
        });
        height = pelvis ? pelvis.position.y : 0;
    }
    const skeleton = extras?.skeleton === 'female' || extras?.skeleton === 'male' ? extras.skeleton : null;
    return new ClipSet(gltf.animations, height, nodeMeasures(gltf.scene), skeleton);
}
const clipSets = new WeakMap();
/**
 * Drop a shared set so the next load uses the loader again. Existing callers
 * keep their set, and a pending load is not cancelled.
 */
export function clearClipSetCache(url, options = {}) {
    const loader = options.loader ?? peekDefaultAvatarLoader();
    if (loader)
        clipSets.get(loader)?.delete(url);
}
/** Loads and shares a clip set per loader and URL. Treat shared clips as read-only. */
export async function loadClipSet(url, options = {}) {
    if (!url)
        throw new Error('rocketbox-threejs: clip set URL must not be empty');
    const loader = resolveLoader(options.loader);
    let cache = clipSets.get(loader);
    if (!cache)
        clipSets.set(loader, (cache = new Map()));
    const { signal, onProgress } = options;
    if (signal?.aborted)
        throw signal.reason;
    let load = cache.get(url);
    if (!load) {
        // a first call without a signal can never cancel the load: load as usual
        const controller = signal ? new AbortController() : null;
        const progress = new Set();
        // Only pass a progress callback when the initiating call asked for one,
        // avoiding unnecessary byte counting (and missing ProgressEvent in Node).
        const dispatchProgress = onProgress
            ? (event) => {
                for (const listener of [...progress])
                    listener(event);
            }
            : undefined;
        const entry = {
            promise: parseClipSet(url, loader, controller?.signal, dispatchProgress),
            controller,
            waiting: 0,
            progress,
            settled: false,
        };
        entry.promise.then(() => {
            entry.settled = true;
            entry.controller = null;
            entry.progress.clear();
        }, () => {
            entry.settled = true;
            entry.controller = null;
            entry.progress.clear();
            if (cache.get(url) === entry)
                cache.delete(url);
        });
        cache.set(url, (load = entry));
    }
    const shared = load;
    // Wrap each callback so two calls passing the same function each get events
    // and aborting one only removes its own subscription.
    const listener = onProgress && !shared.settled ? (event) => onProgress(event) : undefined;
    if (listener)
        shared.progress.add(listener);
    if (!signal || !shared.controller) {
        if (!signal)
            shared.controller = null;
        if (!signal)
            return shared.promise;
        return untilAborted(shared.promise, signal, () => {
            if (listener)
                shared.progress.delete(listener);
        });
    }
    shared.waiting += 1;
    return untilAborted(shared.promise, signal, () => {
        if (listener)
            shared.progress.delete(listener);
        shared.waiting -= 1;
        if (shared.waiting > 0 || !shared.controller)
            return;
        // nobody wants it any more: stop the download and let the next call start afresh
        if (cache.get(url) === shared)
            cache.delete(url);
        shared.controller.abort();
    });
}
async function parseClipSet(url, loader, signal, onProgress) {
    const gltf = await loadGltf(url, loader, signal, onProgress);
    if (!gltf.animations?.length) {
        throw new Error(`rocketbox-threejs: ${url} contains no clips, so it is not a clip set. Check the path: it may be an avatar file.`);
    }
    return clipSetFromGltf(gltf);
}
//# sourceMappingURL=clips.js.map
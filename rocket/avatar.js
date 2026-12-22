import { LoaderUtils, } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { clone as cloneSkinned } from 'three/addons/utils/SkeletonUtils.js';
import { disposeLoaded, SharedResources } from './dispose.js';
import { isHandHolder } from './hand-holders.js';
import { boneKey } from './names.js';
import { joinAssetUrl } from './asset-url.js';
const HAIR_DEFAULTS = { alphaTest: 0.02, renderOrder: 1 };
/** Applies the hair settings to every mesh whose material is alpha-blended. */
function applyHair(scene, hair) {
    const alphaTest = hair.alphaTest ?? HAIR_DEFAULTS.alphaTest;
    const renderOrder = hair.renderOrder ?? HAIR_DEFAULTS.renderOrder;
    scene.traverse((object) => {
        const mesh = object;
        if (!mesh.isMesh)
            return;
        const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        const blended = materials.filter((m) => m.transparent);
        if (!blended.length)
            return;
        mesh.renderOrder = renderOrder;
        for (const material of blended) {
            if (material.alphaTest === alphaTest)
                continue;
            material.alphaTest = alphaTest;
            material.needsUpdate = true; // alphaTest > 0 changes the shader
        }
    });
}
const LEVELS = ['high', 'mid', 'low', 'full'];
/**
 * The URL of an avatar file. Throws on an id that is empty or only
 * whitespace, on a file name ending in `.glb` (with the id and level to pass
 * instead), and on a level the pipeline does not write.
 */
export function avatarUrl(ref) {
    // trimmed, so a file name pasted with a trailing space is caught too
    const trimmed = ref.id ? ref.id.trim() : '';
    if (!trimmed) {
        throw new Error('rocketbox-threejs: provide a non-empty avatar id, such as "Female_Adult_01"');
    }
    if (/\.glb$/i.test(trimmed)) {
        // '.glb' alone has no id in it to suggest
        const fileName = /^(.+?)(?:\.(high|mid|low|full))?\.glb$/i.exec(trimmed);
        const id = fileName?.[1] ?? 'Female_Adult_01';
        const lod = fileName?.[2] ? `, lod: ${JSON.stringify(fileName[2].toLowerCase())}` : '';
        throw new Error(`rocketbox-threejs: ${JSON.stringify(ref.id)} is a file name, not an avatar id; pass { id: ${JSON.stringify(id)}${lod} }`);
    }
    const lod = ref.lod ?? 'mid';
    if (!LEVELS.includes(lod)) {
        throw new Error(`rocketbox-threejs: unknown level ${JSON.stringify(lod)}; expected ${LEVELS.join(', ')}`);
    }
    const file = `${encodeURIComponent(ref.id)}.${lod}.glb`;
    return joinAssetUrl(ref.baseUrl ?? '', file);
}
let decoderPromise;
let loadedDecoder;
/**
 * Loads three's `MeshoptDecoder` on first use. Importing that module
 * instantiates its WebAssembly decoder, so it must not be imported
 * statically: importing this package should compile nothing, and a
 * page whose CSP forbids WebAssembly should only meet the decoder
 * when it actually loads a compressed file.
 */
function loadMeshoptDecoder() {
    decoderPromise ??= import('three/addons/libs/meshopt_decoder.module.js')
        .then(({ MeshoptDecoder }) => {
        loadedDecoder = MeshoptDecoder;
        return MeshoptDecoder;
    })
        .catch((error) => {
        // Do not keep a rejected promise (a missing import map entry for
        // `three/addons/`, say): a later load should be able to try again.
        decoderPromise = undefined;
        throw error;
    });
    return decoderPromise;
}
function syncDecoder() {
    if (!loadedDecoder) {
        throw new Error('rocketbox-threejs: the meshopt decoder is not loaded yet; await its `ready` first');
    }
    return loadedDecoder;
}
/**
 * A stand-in with the `MeshoptDecoder` shape that `GLTFLoader` expects.
 * `GLTFLoader` only calls `decodeGltfBufferAsync` (and reads
 * `supported`), so decoding waits for the dynamic import; the
 * synchronous decoders delegate once the module has loaded.
 */
const lazyMeshoptDecoder = {
    supported: typeof WebAssembly === 'object',
    get ready() {
        return loadMeshoptDecoder().then((decoder) => decoder.ready);
    },
    decodeVertexBuffer: (target, count, size, source, filter) => syncDecoder().decodeVertexBuffer(target, count, size, source, filter),
    decodeIndexBuffer: (target, count, size, source) => syncDecoder().decodeIndexBuffer(target, count, size, source),
    decodeIndexSequence: (target, count, size, source) => syncDecoder().decodeIndexSequence(target, count, size, source),
    decodeGltfBuffer: (target, count, size, source, mode, filter) => syncDecoder().decodeGltfBuffer(target, count, size, source, mode, filter),
    useWorkers: (count) => {
        void loadMeshoptDecoder().then((decoder) => decoder.useWorkers(count));
    },
    decodeGltfBufferAsync: async (count, size, source, mode, filter) => (await loadMeshoptDecoder()).decodeGltfBufferAsync(count, size, source, mode, filter),
};
let sharedLoader;
/** The loader `loadAvatar` and `loadClipSet` use when none is given: GLTFLoader with the meshopt decoder. */
export function defaultAvatarLoader() {
    sharedLoader ??= new GLTFLoader().setMeshoptDecoder(lazyMeshoptDecoder);
    return sharedLoader;
}
/** Returns the default loader only if it has already been created. */
export function peekDefaultAvatarLoader() {
    return sharedLoader;
}
/**
 * Returns `defaultAvatarLoader()` when omitted, or ensures a custom loader has
 * the meshopt decoder attached when it exposes `setMeshoptDecoder` and none is set.
 * Shared by `loadAvatar` and `loadClipSet`.
 */
export function resolveLoader(loader) {
    if (!loader)
        return defaultAvatarLoader();
    // GLTFLoader already declares both members in @types/three; widen only for
    // non-GLTFLoader stubs/mocks that omit them.
    const gltfLoader = loader;
    if (!gltfLoader.meshoptDecoder && typeof gltfLoader.setMeshoptDecoder === 'function') {
        gltfLoader.setMeshoptDecoder(lazyMeshoptDecoder);
    }
    return loader;
}
/**
 * The error a failed load throws: it names the URL, keeps the loader's error
 * as `cause`, and hints at the fix the cause points to. A missing meshopt
 * decoder is the loader's setup, not the path; an HTTP error or an HTML page
 * served for a missing file is the path. Anything else gets no hint, rather
 * than a wrong one. Shared by `loadAvatar` and `loadClipSet`.
 */
export function loadFailure(url, cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    let hint = '';
    if (/setMeshoptDecoder|meshopt decoder/i.test(message)) {
        hint =
            ' The loader has no meshopt decoder: call loader.setMeshoptDecoder(MeshoptDecoder) on it, or leave the loader out to use the default one.';
    }
    else if (/responded with \d{3}\b/.test(message)) {
        hint = ' Check the path: the server answered with an error, not a glTF file.';
    }
    else if (cause instanceof SyntaxError || /unexpected token|not valid JSON|<!doctype|<html/i.test(message)) {
        hint = ' Check the path: the response may be HTML, not a glTF file.';
    }
    return new Error(`rocketbox-threejs: could not load ${url}.${hint}`, { cause });
}
/**
 * The promise's result, or the signal's reason as soon as it aborts. On the
 * abort, `aborted` gets the promise, to free a result that arrives later.
 */
export function untilAborted(promise, signal, aborted) {
    return new Promise((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
            if (settled)
                return;
            reject(signal.reason);
            aborted(promise);
        };
        const settle = (next) => (value) => {
            settled = true;
            signal.removeEventListener('abort', onAbort);
            next(value);
        };
        if (signal.aborted)
            return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(settle(resolve), settle(reject));
    });
}
/** Frees a glTF that arrives after its load was cancelled. */
const freeLate = (late) => late.then((gltf) => gltf?.scene && disposeLoaded(gltf.scene), () => { });
/**
 * A progress event for `onProgress`: a real `ProgressEvent` where there is
 * one, and an object with the same fields where there is none (Node).
 */
function progressEvent(loaded, total) {
    const init = { lengthComputable: total > 0, loaded, total };
    if (typeof ProgressEvent === 'function')
        return new ProgressEvent('progress', init);
    return { type: 'progress', ...init };
}
/**
 * GLTFLoader.load with the fetch under the caller's signal. Three's own
 * FileLoader cannot cancel one load (r160 has no abort, later releases abort
 * every load of the loader, and loads of one URL share a request), so the
 * file is fetched here with the loader's settings (path, URL modifier,
 * request headers, credentials, the manager's abort) and parsed by the loader.
 */
async function fetchGltf(url, loader, signal, onProgress) {
    const { manager } = loader;
    const resolved = manager.resolveURL((loader.path || '') + url);
    const base = LoaderUtils.extractUrlBase(url);
    const resourcePath = loader.resourcePath || (loader.path ? LoaderUtils.resolveURL(base, loader.path) : base);
    // three r179+ lets LoadingManager.abort() cancel its loads; r160 has no abortController
    const managerSignal = manager.abortController?.signal;
    manager.itemStart(resolved);
    try {
        let response = await fetch(resolved, {
            headers: new Headers(loader.requestHeader),
            credentials: loader.withCredentials ? 'include' : 'same-origin',
            signal: managerSignal && AbortSignal.any ? AbortSignal.any([signal, managerSignal]) : signal,
        });
        if (response.status !== 200 && response.status !== 0) {
            // the shape of three's HttpError
            throw Object.assign(new Error(`fetch for "${response.url}" responded with ${response.status}: ${response.statusText}`), { response });
        }
        if (onProgress && response.body) {
            const total = Number(response.headers.get('X-File-Size') ?? response.headers.get('Content-Length')) || 0;
            let loaded = 0;
            const counter = new TransformStream({
                transform(chunk, controller) {
                    loaded += chunk.byteLength;
                    onProgress(progressEvent(loaded, total));
                    controller.enqueue(chunk);
                },
            });
            response = new Response(response.body.pipeThrough(counter));
        }
        const data = await response.arrayBuffer();
        if (signal.aborted)
            throw signal.reason;
        return await loader.parseAsync(data, resourcePath);
    }
    catch (cause) {
        if (!signal.aborted)
            manager.itemError(resolved);
        throw cause;
    }
    finally {
        manager.itemEnd(resolved);
    }
}
/**
 * Loads a glTF. With a signal, a stock GLTFLoader's file is fetched so the
 * download can stop; any other loader (a subclass with its own load, or
 * another shape) loads as usual and its late result is freed. Shared by
 * `loadAvatar` and `loadClipSet`.
 */
export async function loadGltf(url, loader, signal, onProgress) {
    if (signal?.aborted)
        throw signal.reason;
    try {
        if (!signal)
            return await loader.loadAsync(url, onProgress);
        const stock = loader.load === GLTFLoader.prototype.load && loader.loadAsync === GLTFLoader.prototype.loadAsync;
        const loading = stock ? fetchGltf(url, loader, signal, onProgress) : loader.loadAsync(url, onProgress);
        return await untilAborted(loading, signal, freeLate);
    }
    catch (cause) {
        if (signal?.aborted)
            throw signal.reason;
        throw loadFailure(url, cause);
    }
}
/**
 * True for a plain name such as `Female_Adult_01`: no `/`, `.` or `:`, so not
 * a path or URL. A blank string is not one: `avatarUrl` refuses it as an id.
 */
function isBareName(source) {
    return (typeof source === 'string' &&
        source.trim() !== '' &&
        !source.includes('/') &&
        !source.includes('.') &&
        !source.includes(':'));
}
/** Loads an avatar by URL or by name and detail level. */
export async function loadAvatar(source, options = {}) {
    const url = typeof source === 'string' ? source : avatarUrl(source);
    if (!url)
        throw new Error('rocketbox-threejs: avatar URL must not be empty');
    const loader = resolveLoader(options.loader);
    const { signal } = options;
    let gltf;
    try {
        gltf = await loadGltf(url, loader, signal, options.onProgress);
    }
    catch (error) {
        // an abort is rethrown as it is: its reason is not a load failure
        if (!signal?.aborted && error instanceof Error && isBareName(source)) {
            error.message += ` ${source} looks like an avatar id: pass { id: '${source}', baseUrl } or avatarUrl(...).`;
        }
        throw error;
    }
    if (signal?.aborted) {
        if (gltf.scene)
            disposeLoaded(gltf.scene);
        throw signal.reason;
    }
    let hasMesh = false;
    gltf.scene?.traverse((object) => {
        if (object.isMesh)
            hasMesh = true;
    });
    if (!hasMesh) {
        throw new Error(`rocketbox-threejs: ${url} contains no meshes, so it is not an avatar file. Check the path: it may be a clip set.`);
    }
    return avatarFromGltf(gltf, options);
}
/**
 * SkeletonUtils.clone, then one skeleton per source skeleton: SkeletonUtils
 * gives every skinned mesh a skeleton of its own, which multiplies the bone
 * matrix updates (Police_Female_01's 2 skeletons became 8 per clone). What
 * `attachToHand` put in a hand is left out of the copy: it is taken out
 * after cloning, since SkeletonUtils walks both trees in step.
 */
function cloneScene(source) {
    const clone = cloneSkinned(source);
    const held = [];
    const walk = (a, b) => {
        if (!b)
            return;
        if (isHandHolder(a))
            return void held.push(b);
        a.children.forEach((child, i) => walk(child, b.children[i]));
    };
    walk(source, clone);
    for (const copy of held)
        copy.removeFromParent();
    const sourceMeshes = [];
    const clonedMeshes = [];
    const kept = (o) => o === source || !o.parent || (!isHandHolder(o.parent) && kept(o.parent));
    source.traverse((o) => {
        if (o.isSkinnedMesh && kept(o))
            sourceMeshes.push(o);
    });
    clone.traverse((o) => {
        if (o.isSkinnedMesh)
            clonedMeshes.push(o);
    });
    if (sourceMeshes.length !== clonedMeshes.length)
        return clone;
    const shared = new Map();
    sourceMeshes.forEach((sourceMesh, i) => {
        const mesh = clonedMeshes[i];
        if (!mesh)
            return;
        const skeleton = shared.get(sourceMesh.skeleton);
        if (skeleton)
            mesh.bind(skeleton, mesh.bindMatrix);
        else
            shared.set(sourceMesh.skeleton, mesh.skeleton);
    });
    return clone;
}
/** The resources of every scene a handle was made for, so two handles on one scene share one count. */
const owners = new WeakMap();
/**
 * How many live handles share each scene object. Two handles on one scene
 * share its place in the graph and its skeletons too, so detaching and
 * skeleton disposal wait for the last of them; a clone has a scene of its
 * own and counts separately.
 */
const sceneHandles = new WeakMap();
/**
 * Wraps a glTF you loaded yourself. The handle owns its GPU resources from
 * here on. A second handle on the same scene shares them: they are freed when
 * the last handle (or clone) is disposed. That consumes the glTF (its images
 * are closed), so wrapping it again throws, unless the last handle was
 * disposed with `{ keepImages: true }`.
 */
export function avatarFromGltf(gltf, options = {}) {
    const { scene } = gltf;
    let resources = owners.get(scene);
    if (!resources || resources.disposed) {
        resources = SharedResources.collect(scene);
        if (resources.consumed) {
            throw new Error('rocketbox-threejs: this glTF was consumed (its images were closed); see dispose({ keepImages })');
        }
        owners.set(scene, resources);
    }
    if (options.castShadow !== undefined || options.receiveShadow !== undefined) {
        scene.traverse((object) => {
            if (!object.isMesh)
                return;
            if (options.castShadow !== undefined)
                object.castShadow = options.castShadow;
            if (options.receiveShadow !== undefined)
                object.receiveShadow = options.receiveShadow;
        });
    }
    if (options.hair !== false)
        applyHair(scene, options.hair ?? {});
    return createAvatar(scene, gltf.animations ?? [], resources.retain());
}
/**
 * One avatar in the scene. Add `avatar.scene` to your scene; drive the face
 * with `setMorph`, the body with an `AvatarAnimator`.
 */
export class Avatar {
    /** The avatar's root object. */
    scene;
    /** The body's skeleton (the first skinned mesh's); null when the file has no skin. */
    skeleton;
    /**
     * Every skinned mesh, all on one set of bones: one per material, usually
     * the body (no face shapes), the head and the hair/eyelashes. Profession
     * avatars add their equipment; Female_Adult_16 has a single material.
     */
    skinnedMeshes;
    /** Face shapes by name. One shape can live on several meshes (head, hair/eyelashes); `setMorph` sets them all. */
    morphs;
    /** Clips stored in the file itself, if any. */
    animations;
    bones = new Map();
    resources;
    released = false;
    /** Not for use: create avatars with `loadAvatar`, `avatarFromGltf` or `clone`. */
    constructor(scene, animations) {
        const resources = handoff;
        if (!resources)
            throw new Error('rocketbox-threejs: create avatars with loadAvatar, avatarFromGltf or clone');
        handoff = null;
        this.scene = scene;
        this.animations = animations;
        this.resources = resources;
        const skinned = [];
        const morphs = new Map();
        scene.traverse((object) => {
            if (object.isBone) {
                const key = boneKey(object.name);
                if (!this.bones.has(key))
                    this.bones.set(key, object);
            }
            if (object.isSkinnedMesh)
                skinned.push(object);
            const mesh = object;
            if (mesh.isMesh && mesh.morphTargetDictionary) {
                for (const [name, index] of Object.entries(mesh.morphTargetDictionary)) {
                    let list = morphs.get(name);
                    if (!list)
                        morphs.set(name, (list = []));
                    list.push({ mesh, index });
                }
            }
        });
        this.skinnedMeshes = skinned;
        this.skeleton = skinned[0]?.skeleton ?? null;
        this.morphs = morphs;
        sceneHandles.set(scene, (sceneHandles.get(scene) ?? 0) + 1);
    }
    /**
     * The bone of that name; spaces and underscores count alike ("Bip01 Head" =
     * "Bip01_Head"). Undefined when the rig has no such bone: some rigs lack the
     * face bones (Female_Adult_16 has 53 bones, Police_Female_01 and
     * Police_Male_02 64, without `Bip01 MNose`).
     *
     * `getBone('Bip01')` is undefined too: in the converted files `Bip01` is the
     * root node, a plain `Object3D`, not a bone. Get it with
     * `avatar.scene.getObjectByName('Bip01')`.
     */
    getBone(name) {
        return this.bones.get(boneKey(name));
    }
    /**
     * Sets a face shape on every mesh that has it. Returns false when no mesh
     * has it. Throws a `TypeError` when `weight` is not a number and a
     * `RangeError` when it is NaN; weights below 0 or above 1 are kept.
     */
    setMorph(name, weight) {
        if (typeof weight !== 'number') {
            throw new TypeError(`rocketbox-threejs: setMorph("${name}") needs a number, got ${describe(weight)}`);
        }
        if (Number.isNaN(weight))
            throw new RangeError(`rocketbox-threejs: setMorph("${name}") needs a number, got NaN`);
        const bindings = this.morphs.get(name);
        if (!bindings || this.released)
            return false;
        for (const { mesh, index } of bindings) {
            const influences = mesh.morphTargetInfluences;
            if (influences)
                influences[index] = weight;
        }
        return true;
    }
    /** A face shape's weight (from the first mesh that has it), or undefined. */
    getMorph(name) {
        const first = this.morphs.get(name)?.[0];
        return first ? first.mesh.morphTargetInfluences?.[first.index] : undefined;
    }
    /** Sets every face shape back to 0. */
    resetMorphs() {
        for (const name of this.morphs.keys())
            this.setMorph(name, 0);
    }
    /**
     * A second copy of this avatar with its own bones and face weights
     * (SkeletonUtils.clone). Geometry, materials and textures are shared; they
     * are freed when the last copy is disposed. What `attachToHand` put in a
     * hand is left out.
     */
    clone() {
        if (this.released)
            throw new Error('rocketbox-threejs: cannot clone a disposed avatar');
        return createAvatar(cloneScene(this.scene), this.animations, this.resources.retain());
    }
    /**
     * Removes the avatar from its parent and frees its skeleton textures. Its
     * geometries, materials and textures are freed too, unless a clone still
     * uses them. When another handle shares this scene, the scene stays in
     * place with its skeletons until that handle is disposed too. Safe to
     * call twice.
     *
     * Disposing the last handle closes the decoded images, which consumes the
     * glTF: `avatarFromGltf` on it throws. With `keepImages` they stay open, so
     * a cached glTF can be wrapped again (React StrictMode, `useLoader`).
     */
    dispose(options = {}) {
        if (this.released)
            return;
        this.released = true;
        const handles = (sceneHandles.get(this.scene) ?? 1) - 1;
        sceneHandles.set(this.scene, handles);
        if (handles === 0) {
            this.scene.removeFromParent();
            const skeletons = new Set();
            for (const mesh of this.skinnedMeshes)
                skeletons.add(mesh.skeleton);
            for (const skeleton of skeletons)
                skeleton.dispose();
        }
        this.resources.release(options.keepImages);
    }
    get disposed() {
        return this.released;
    }
}
/** How an argument that isn't a number is named in an error. */
function describe(value) {
    if (typeof value === 'string')
        return `the string "${value}"`;
    return value === null ? 'null' : typeof value;
}
/**
 * The resources the next Avatar takes. Passed beside the constructor, so
 * the public type declarations never name the internal SharedResources.
 */
let handoff = null;
class AvatarHandle extends Avatar {
    constructor(scene, animations) {
        super(scene, animations);
    }
}
function createAvatar(scene, animations, resources) {
    handoff = resources;
    try {
        return new AvatarHandle(scene, animations);
    }
    finally {
        handoff = null;
    }
}
//# sourceMappingURL=avatar.js.map
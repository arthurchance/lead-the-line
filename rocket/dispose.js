/** How many live resource sets hold each geometry, material, texture and image (scenes wrapped apart can share them). */
const holders = new WeakMap();
/** Adds `by` to an object's holder count; returns what is left. */
function hold(item, by) {
    const left = (holders.get(item) ?? 0) + by;
    holders.set(item, left);
    return left;
}
/** Images that were closed: they can never be uploaded again. */
const closedImages = new WeakSet();
/** The image a texture draws now, if it can be closed. */
function closable(texture) {
    const data = (texture.source?.data ?? texture.image);
    return data && typeof data.close === 'function' ? data : undefined;
}
/**
 * The GPU resources one loaded glTF owns. SkeletonUtils.clone shares
 * geometries, materials and textures between an avatar and its clones, so the
 * set is reference counted: it is freed when the last handle lets go.
 */
export class SharedResources {
    geometries = new Set();
    materials = new Set();
    textures = new Set();
    /** The decoded images behind the textures that can be closed. */
    images = new Set();
    users = 0;
    freed = false;
    static collect(root) {
        const res = new SharedResources();
        root.traverse((object) => {
            const { geometry, material } = object;
            if (geometry?.isBufferGeometry)
                res.geometries.add(geometry);
            if (!material)
                return;
            for (const m of Array.isArray(material) ? material : [material]) {
                res.materials.add(m);
                for (const texture of texturesOf(m)) {
                    res.textures.add(texture);
                    const image = closable(texture);
                    if (image)
                        res.images.add(image);
                }
            }
        });
        return res;
    }
    /** Counts one more handle that uses these resources. */
    retain() {
        if (this.freed)
            throw new Error('rocketbox-threejs: these avatar resources were already disposed');
        if (this.users === 0) {
            for (const set of [this.geometries, this.materials, this.textures, this.images]) {
                for (const item of set)
                    hold(item, 1);
            }
        }
        this.users += 1;
        return this;
    }
    /**
     * Lets go of one handle; when it was the last, frees what no other set
     * holds, and closes the ImageBitmaps (which hold memory beyond the GPU
     * copy) unless `keepImages`, which lets the scene be wrapped again.
     */
    release(keepImages = false) {
        if (this.freed || this.users === 0)
            return;
        this.users -= 1;
        if (this.users > 0)
            return;
        this.freed = true;
        for (const set of [this.geometries, this.materials, this.textures]) {
            for (const item of set)
                if (hold(item, -1) === 0)
                    item.dispose();
        }
        for (const image of this.images) {
            if (hold(image, -1) > 0 || keepImages)
                continue;
            image.close();
            closedImages.add(image);
        }
    }
    get disposed() {
        return this.freed;
    }
    /** True when a texture draws an image an earlier dispose closed: it can never be drawn again. */
    get consumed() {
        for (const t of this.textures) {
            const image = closable(t);
            if (image && closedImages.has(image))
                return true;
        }
        return false;
    }
}
/** Frees a loaded scene nobody was handed: a load that was cancelled. */
export function disposeLoaded(root) {
    SharedResources.collect(root).retain().release();
}
/** Every texture a material holds, in any slot (map, normalMap, uniforms, …). */
export function texturesOf(material) {
    const found = [];
    const visit = (value) => {
        if (value && typeof value === 'object' && value.isTexture)
            found.push(value);
    };
    for (const value of Object.values(material))
        visit(value);
    const uniforms = material.uniforms;
    if (uniforms)
        for (const u of Object.values(uniforms))
            visit(u?.value);
    return found;
}
//# sourceMappingURL=dispose.js.map
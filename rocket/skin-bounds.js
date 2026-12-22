import { Matrix4, Quaternion, Sphere, Vector3, } from 'three';
/** Room for what the bones do not move: the face shapes shift vertices by a few centimetres. */
const MARGIN = 1.05;
/**
 * Reach by geometry and anchor name: the clones of an avatar share their
 * geometries. Stored without the scale of the nodes above the bones (see
 * `pathScale`), which a clone may set differently and anyone may change.
 * Only a reach that could be measured is stored (see `usableReach`).
 */
const reaches = new WeakMap();
const point = new Vector3();
const local = new Vector3();
const scratch = new Matrix4();
const conjugate = new Quaternion();
/** The nodes from `object` up to, not including, `root`; null when `root` is not above it. */
function pathTo(root, object) {
    const path = [];
    for (let node = object; node !== root; node = node.parent) {
        if (!node)
            return null;
        path.push(node);
    }
    return path;
}
/**
 * How much the scales of the nodes from the root down to the anchor (a path
 * from the anchor up, as `pathTo` gives it) stretch what hangs below them:
 * the largest product of the scales from the top down to any node of the
 * path, so a part bound to a bone above the anchor is covered too.
 */
function pathScale(path) {
    let product = 1;
    let largest = 0;
    for (let i = path.length - 1; i >= 0; i--) {
        const s = path[i]?.scale;
        if (s)
            product *= Math.max(Math.abs(s.x), Math.abs(s.y), Math.abs(s.z));
        largest = Math.max(largest, product);
    }
    return largest || 1;
}
/** Whether a measured reach may be kept: a geometry with vertices never reaches 0. */
function usableReach(reach, mesh) {
    return Number.isFinite(reach) && (reach > 0 || !mesh.geometry.getAttribute('position')?.count);
}
/** Whether the node's scale collapses an axis, so lengths under it measure as 0. */
function collapsedScale(node) {
    const { x, y, z } = node.scale;
    return !x || !y || !z || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z);
}
/**
 * How far a vertex of the mesh can get from the anchor bone, whatever the
 * bones' rotations: for each vertex and each bone that moves it, the length
 * of the bone chain from the anchor to that bone, plus the vertex's distance
 * from that bone in the bind pose. A blended vertex lies between the places
 * its bones would put it, so the largest of these bounds it. Lengths are in
 * the root's units: each node's matrix is built from the local matrices
 * below the root, the root itself being the identity, so a scale on the
 * root or above it (an avatar brought in by growing it, one axis at a time
 * included) does not shrink the measure. Local matrices must be up to date.
 */
function measureReach(mesh, root, anchor) {
    const { skeleton, geometry } = mesh;
    const position = geometry.getAttribute('position');
    const skinIndex = geometry.getAttribute('skinIndex');
    const skinWeight = geometry.getAttribute('skinWeight');
    // Each node's matrix relative to the root, from the local matrices.
    const relative = new Map();
    const relativeMatrix = (node) => {
        let matrix = relative.get(node);
        if (matrix)
            return matrix;
        const path = [];
        for (let n = node; n && n !== root; n = n.parent)
            path.push(n);
        matrix = new Matrix4();
        for (let i = path.length - 1; i >= 0; i--) {
            const step = path[i];
            if (step)
                matrix.multiply(step.matrix);
        }
        relative.set(node, matrix);
        return matrix;
    };
    const place = (node, target) => target.setFromMatrixPosition(relativeMatrix(node));
    // Distance along the bones from every node above the anchor to the anchor.
    const above = new Map();
    const anchorPlace = place(anchor, new Vector3());
    let walked = 0;
    const from = anchorPlace.clone();
    const to = new Vector3();
    for (let node = anchor; node; node = node.parent) {
        place(node, to);
        walked += from.distanceTo(to);
        above.set(node, walked);
        from.copy(to);
        if (node === root)
            break;
    }
    // Each bone: its chain length to the anchor, its place in the bind pose and
    // the scale from bind space to the root's units.
    const chains = [];
    const binds = [];
    const scales = [];
    skeleton.bones.forEach((bone, index) => {
        let chain = 0;
        let node = bone;
        place(bone, from);
        while (node && !above.has(node)) {
            node = node.parent;
            if (!node)
                break;
            place(node, to);
            chain += from.distanceTo(to);
            from.copy(to);
        }
        // not under the root's bones at all: the straight line stands in
        chain = node ? chain + (above.get(node) ?? 0) : place(bone, from).distanceTo(anchorPlace);
        chains.push(chain);
        const inverse = skeleton.boneInverses[index];
        if (!inverse) {
            binds.push(new Vector3());
            scales.push(1);
            return;
        }
        binds.push(new Vector3().setFromMatrixPosition(scratch.copy(inverse).invert()));
        scales.push(scratch.multiplyMatrices(relativeMatrix(bone), inverse).getMaxScaleOnAxis());
    });
    let reach = 0;
    if (!position || !skinIndex || !skinWeight)
        return Math.max(0, ...chains);
    for (let i = 0; i < position.count; i++) {
        local.fromBufferAttribute(position, i).applyMatrix4(mesh.bindMatrix);
        for (let k = 0; k < skinIndex.itemSize; k++) {
            if (skinWeight.getComponent(i, k) <= 0)
                continue;
            const bone = skinIndex.getComponent(i, k);
            const bind = binds[bone];
            if (!bind)
                continue;
            const distance = (chains[bone] ?? 0) + local.distanceTo(bind) * (scales[bone] ?? 1);
            if (distance > reach)
                reach = distance;
        }
    }
    return reach;
}
/**
 * Keeps the bounding spheres of an avatar's skinned meshes around its body.
 *
 * three computes a skinned mesh's bounding sphere once, in the pose of the
 * first frame it is drawn, and never again: a clip that carries the pelvis
 * away leaves the sphere behind, and the mesh is culled while it is in view
 * (and missed by a Raycaster). Skinning every vertex again each frame would
 * be exact and far too slow (0.8 ms per avatar and frame, measured), and
 * switching culling off draws every avatar that is off screen. Instead each
 * mesh gets one sphere centred on
 * the anchor bone (the pelvis), as large as the mesh can reach from it in
 * any pose (see `measureReach`), and `update` moves the centre with the
 * bone: three vector operations per node between the root and the bone, no
 * matrices and no vertices.
 *
 * The reach assumes the bones keep their lengths, as they do unless clips
 * move or scale bones below the anchor (`rootPositionOnly: false`). Scales
 * on the anchor and on the nodes above it are read in `update`.
 *
 * A scale on the root or above it does not enter the measure (see
 * `measureReach`), so an animator made while the avatar is at scale 0, or
 * growing back one axis at a time, still measures the full reach. A zero
 * scale between the root and the anchor does enter it, and flattens every
 * length under it: such a reach is neither kept nor cached, the sphere
 * stays infinite so nothing is culled, and `update` measures it once the
 * scale is back.
 */
export class BodyBounds {
    root;
    anchor;
    /** The nodes from the anchor up to below the root. */
    anchorPath;
    tracked = [];
    /**
     * @param root the avatar's root; local matrices below it must be up to date
     * @param anchor the bone the spheres follow: the pelvis
     */
    constructor(root, anchor) {
        this.root = root;
        this.anchor = anchor;
        this.anchorPath = pathTo(root, anchor) ?? [];
        root.traverse((object) => {
            const mesh = object;
            // a detached mesh is not skinned in its own space: left to three
            if (!mesh.isSkinnedMesh || mesh.bindMode !== 'attached')
                return;
            const path = pathTo(root, mesh);
            if (!path)
                return;
            let known = reaches.get(mesh.geometry);
            if (!known)
                reaches.set(mesh.geometry, (known = new Map()));
            const key = `${anchor.name}/${mesh.skeleton.bones.length}`;
            let reach = known.get(key);
            let pending = null;
            if (reach === undefined) {
                reach = this.collapsed() ? NaN : (measureReach(mesh, root, anchor) * MARGIN) / pathScale(this.anchorPath);
                if (usableReach(reach, mesh))
                    known.set(key, reach);
                else {
                    reach = Infinity;
                    pending = key;
                }
            }
            this.tracked.push({ mesh, sphere: new Sphere(), reach, key: pending, chain: path.reverse() });
        });
        this.update();
    }
    /** Whether a scale between the root and the anchor collapses the measure. */
    collapsed() {
        return this.anchorPath.some(collapsedScale);
    }
    /** Measures the reaches that could not be measured when this was made, once the scale allows it. */
    measurePending() {
        let pending = false;
        for (const tracked of this.tracked) {
            if (tracked.key === null)
                continue;
            // another animator, or a clone sharing the geometry, may have measured it since
            const known = reaches.get(tracked.mesh.geometry)?.get(tracked.key);
            if (known === undefined)
                pending = true;
            else {
                tracked.reach = known;
                tracked.key = null;
            }
        }
        if (!pending || this.collapsed())
            return;
        this.root.updateWorldMatrix(true, true);
        for (const tracked of this.tracked) {
            if (tracked.key === null)
                continue;
            const reach = (measureReach(tracked.mesh, this.root, this.anchor) * MARGIN) / pathScale(this.anchorPath);
            if (!usableReach(reach, tracked.mesh))
                continue;
            let known = reaches.get(tracked.mesh.geometry);
            if (!known)
                reaches.set(tracked.mesh.geometry, (known = new Map()));
            known.set(tracked.key, reach);
            tracked.reach = reach;
            tracked.key = null;
        }
    }
    /** Moves every sphere to where the anchor bone is now. Reads positions, rotations and scales, not matrices. */
    update() {
        if (this.tracked.some(({ key }) => key !== null))
            this.measurePending();
        // the anchor in the root's space
        point.set(0, 0, 0);
        for (const node of this.anchorPath)
            point.multiply(node.scale).applyQuaternion(node.quaternion).add(node.position);
        const stretch = pathScale(this.anchorPath);
        for (const { mesh, sphere, reach, chain } of this.tracked) {
            // and from there into the mesh's own space, where three keeps the sphere
            local.copy(point);
            let scale = 1;
            for (const node of chain) {
                const s = node.scale;
                local.sub(node.position).applyQuaternion(conjugate.copy(node.quaternion).conjugate()).divide(s);
                scale *= Math.min(Math.abs(s.x), Math.abs(s.y), Math.abs(s.z));
            }
            sphere.center.copy(local);
            sphere.radius = scale > 0 ? (reach * stretch) / scale : Infinity;
            mesh.boundingSphere = sphere;
            // A box three computed (Box3.setFromObject does) is of the pose it was
            // taken in, and SkinnedMesh.raycast turns rays away on it. Without one
            // three uses the sphere, and computes a box again when asked for it.
            if (mesh.boundingBox !== null)
                mesh.boundingBox = null;
        }
    }
    /** Gives the spheres back to three: it computes them again, in the pose of the next frame drawn. */
    dispose() {
        for (const { mesh, sphere } of this.tracked) {
            if (mesh.boundingSphere === sphere)
                mesh.boundingSphere = null;
        }
        this.tracked.length = 0;
    }
}
//# sourceMappingURL=skin-bounds.js.map
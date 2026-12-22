import { Euler, Matrix4, Object3D, Quaternion, Vector3 } from 'three';
import { avatarScene } from './avatar-target.js';
import { markHandHolder } from './hand-holders.js';
import { boneKey } from './names.js';
/**
 * The palm of the two rigs the clips were made on (Female_Adult_01 and
 * Male_Adult_01), measured once on their right hand: `length` from the hand
 * bone to the middle finger's base, and `palm`, the middle of the palm's
 * skin, in the hand bone's space (metres; x runs along the fingers, y out of
 * the palm, z towards the thumb). The left hand is the mirror image (z
 * negated). Every Rocketbox rig, children's too, shares these axes.
 */
export const HAND_RIGS = {
    female: { length: 0.0939, palm: [0.0516, 0.025, -0.0123] },
    male: { length: 0.0956, palm: [0.0526, 0.029, -0.0087] },
};
/**
 * The grips, for the right hand (the left mirrors them), in the palm frame:
 * origin in the middle of the palm's skin, +Y along the thumb, +Z out of the
 * palm, +X towards the wrist (towards the fingers on the left hand). Each
 * expects the object centred on its own origin and upright, as the demo
 * builds them, and was set by eye on the clips that use it:
 *
 * - `phone`: a 7 × 14 × 0.8 cm box, its top at +Y and the screen facing +Z;
 *   held to the ear (`phone_talk`).
 * - `phone_screen`: the same phone lying in the palm, the screen up
 *   (`phone_text`).
 * - `cup`: a cylinder 10 cm high and 3.5 cm in radius, the rim at +Y; the
 *   rim reaches the lips in `drink`.
 * - `paper`: a folded newspaper, 22 × 30 × 1 cm, the fold at +Y; hangs from
 *   the hand (`newspaper`).
 * - `pen`: a 14 cm stick, the tip at +Y, between the thumb and the index
 *   finger (`work_table`); it sits right only while the hand pinches.
 */
export const HAND_GRIPS = {
    phone: { position: [-0.04, 0.03, 0.009], rotation: [0, 0, 0.7] },
    phone_screen: { position: [0.005, 0.03, 0.012], rotation: [0, 0, Math.PI / 2] },
    cup: { position: [-0.03, 0.051, 0.036], rotation: [0.2, 0, 0] },
    paper: { position: [-0.145, 0, 0.104], rotation: [0, 0.59, -Math.PI / 2] },
    pen: { position: [-0.033, 0.065, -0.009], rotation: [1.253, 0.81, 1.069] },
};
/** The clips that mime holding something, with the hand and the grip, by clip name. */
export const CLIP_PROPS = {
    phone_talk: [{ hand: 'right', grip: 'phone' }],
    phone_text: [{ hand: 'right', grip: 'phone_screen' }],
    drink: [{ hand: 'right', grip: 'cup' }],
    newspaper: [{ hand: 'left', grip: 'paper' }],
    work_table: [{ hand: 'right', grip: 'pen' }],
};
/** What a clip mimes holding (by clip or clip name); empty for every other clip. */
export function clipProps(clip) {
    const name = typeof clip === 'string' ? clip : clip.name;
    return Object.hasOwn(CLIP_PROPS, name) ? (CLIP_PROPS[name] ?? []) : [];
}
const SIDE = { left: 'L', right: 'R' };
/** The palm frame's axes in each hand bone's space (columns X, Y, Z). */
const BASIS = {
    right: new Matrix4().makeBasis(new Vector3(-1, 0, 0), new Vector3(0, 0, 1), new Vector3(0, 1, 0)),
    left: new Matrix4().makeBasis(new Vector3(1, 0, 0), new Vector3(0, 0, -1), new Vector3(0, 1, 0)),
};
/** The first bone (or node) of that name under the avatar. */
function findBone(root, name) {
    const key = boneKey(name);
    let found;
    root.traverse((object) => {
        if (!found && boneKey(object.name) === key)
            found = object;
    });
    return found;
}
/**
 * The holder's transform in the hand bone's space: the palm of the nearer
 * reference rig, scaled to this hand's length, then the grip.
 */
function gripMatrix(handBone, hand, grip) {
    const finger = handBone.children.find((c) => boneKey(c.name) === boneKey(`Bip01 ${SIDE[hand]} Finger2`));
    const length = finger?.position.length() ?? 0;
    const rig = length > 0 && Math.abs(length - HAND_RIGS.male.length) < Math.abs(length - HAND_RIGS.female.length)
        ? HAND_RIGS.male
        : HAND_RIGS.female;
    const k = length > 0 ? length / rig.length : 1;
    const [x, y, z] = rig.palm;
    const matrix = new Matrix4().makeTranslation(x * k, y * k, (hand === 'left' ? -z : z) * k).multiply(BASIS[hand]);
    if (!grip)
        return matrix;
    const position = new Vector3(...grip.position);
    const rotation = new Quaternion().setFromEuler(new Euler(...grip.rotation));
    if (hand === 'left') {
        // the mirror image across the palm frame's X
        position.x = -position.x;
        rotation.set(rotation.x, -rotation.y, -rotation.z, rotation.w);
    }
    return matrix.multiply(new Matrix4().compose(position, rotation, new Vector3(1, 1, 1)));
}
/** True when `value` is an array of exactly three finite numbers. */
function isFiniteVec3(value) {
    // by index, not every(): every() skips the holes of a sparse array
    return Array.isArray(value) && value.length === 3 && [0, 1, 2].every((i) => Number.isFinite(value[i]));
}
/**
 * Puts `object` in the avatar's hand: it is added under a small `Object3D`
 * on `Bip01 L Hand` or `Bip01 R Hand`, placed on the palm with the grip's
 * offset, so it follows the hand through any clip. Without a grip (`undefined`)
 * the object sits at the palm frame's origin (see `HAND_GRIPS`). The palm is
 * scaled to the hand's own length, so the grip fits bodies of any size.
 *
 * Returns `detach`: it takes the object out of the hand and removes the
 * holder, leaving the avatar as it was. The object is not disposed: the
 * caller owns it. Calling `detach` twice, or after the object was moved
 * elsewhere, does nothing to the object. Throws when the avatar has no such
 * hand bone, and a `RangeError` for an unknown hand or grip name, `null`, or
 * a `HandGrip` whose `position` or `rotation` is not an array of three finite
 * numbers.
 *
 * `avatar.clone()` leaves held objects out: attach to each copy with an
 * object of its own.
 */
export function attachToHand(avatar, object, hand, grip) {
    if (!Object.hasOwn(SIDE, hand))
        throw new RangeError(`rocketbox-threejs: unknown hand ${JSON.stringify(hand)}`);
    if (typeof grip === 'string' && !Object.hasOwn(HAND_GRIPS, grip)) {
        throw new RangeError(`rocketbox-threejs: unknown grip ${JSON.stringify(grip)}`);
    }
    if (grip !== undefined && typeof grip !== 'string') {
        const candidate = grip;
        if (!candidate ||
            typeof candidate !== 'object' ||
            !isFiniteVec3(candidate.position) ||
            !isFiniteVec3(candidate.rotation)) {
            throw new RangeError('rocketbox-threejs: a grip needs three finite numbers in position and in rotation');
        }
    }
    const name = `Bip01 ${SIDE[hand]} Hand`;
    const handBone = findBone(avatarScene(avatar), name);
    if (!handBone)
        throw new Error(`rocketbox-threejs: the avatar has no ${name} bone`);
    const holder = new Object3D();
    holder.name = `${hand} hand prop`;
    markHandHolder(holder);
    gripMatrix(handBone, hand, typeof grip === 'string' ? HAND_GRIPS[grip] : (grip ?? null)).decompose(holder.position, holder.quaternion, holder.scale);
    holder.add(object);
    handBone.add(holder);
    return () => {
        if (object.parent === holder)
            holder.remove(object);
        holder.removeFromParent();
    };
}
//# sourceMappingURL=hands.js.map
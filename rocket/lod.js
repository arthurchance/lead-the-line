import { Vector3 } from 'three';
import { avatarScene } from './avatar-target.js';
const MAX_HYSTERESIS = 0.9;
const cameraPosition = new Vector3();
const anchorPosition = new Vector3();
/** How an argument that isn't a number is named in an error. */
function describe(value) {
    if (typeof value === 'string')
        return `the string "${value}"`;
    return value === null ? 'null' : typeof value;
}
/**
 * Shows the `mid` or `low` copy of an avatar by its distance to the camera,
 * and hides the other. Call it each frame (or less often); it returns the
 * level showing. The near copy may be any level (`high`, `full`) loaded into
 * the `mid` slot; the function only switches between the two it is given. `avatar` is what the distance is measured to: usually the
 * group both copies sit in, or the mid copy itself.
 *
 * Both copies keep their own skeleton: animate both, or the shown one.
 *
 * It sets `visible` on the two copies every call, so to hide the avatar, hide
 * the group they sit in, not the copies. Throws a `TypeError` when `distances`
 * is neither a number nor an object with a numeric `low`, and a `RangeError`
 * when the distance is negative or NaN; `Infinity` keeps the near copy.
 */
export function avatarLod(camera, avatar, levels, distances) {
    if (typeof distances !== 'number' && (distances === null || typeof distances !== 'object' || !('low' in distances))) {
        const got = typeof distances === 'object' && distances !== null ? 'an object without low' : describe(distances);
        throw new TypeError(`rocketbox-threejs: avatarLod expected a number or an object with low, got ${got}`);
    }
    const { low: threshold, hysteresis = 0.1 } = typeof distances === 'number' ? { low: distances } : distances;
    // a string low would make `threshold + band` below join text: '5' + 0.5 is '50.5'
    if (typeof threshold !== 'number')
        throw new TypeError(`rocketbox-threejs: avatarLod expected low to be a number, got ${describe(threshold)}`);
    if (!(threshold >= 0))
        throw new RangeError(`rocketbox-threejs: avatarLod distance must be 0 or more, got ${threshold}`);
    const mid = avatarScene(levels.mid);
    const low = avatarScene(levels.low);
    camera.getWorldPosition(cameraPosition);
    avatarScene(avatar).getWorldPosition(anchorPosition);
    const distance = cameraPosition.distanceTo(anchorPosition);
    const showingLow = low.visible && !mid.visible;
    const band = Math.min(MAX_HYSTERESIS, Math.max(0, hysteresis || 0)) * threshold;
    const useLow = showingLow ? distance > threshold - band : distance > threshold + band;
    mid.visible = !useLow;
    low.visible = useLow;
    return useLow ? 'low' : 'mid';
}
//# sourceMappingURL=lod.js.map